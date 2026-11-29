// Админ-панель обращается к своему домену: /api/admin проксирует nginx на admin-api.
const API = '/api/admin';

// Адрес в базе хранится целиком, в админке показываем короткую подпись,
// чтобы длинное название не ломало таблицы.
const LOCATION_FULL = 'Братьев Дюсембиновых 5';
const LOCATION_SHORT = 'Лесная 5';
function locationShort(value) {
    const raw = String(value || '').trim();
    if (!raw) return LOCATION_SHORT;
    return raw === LOCATION_FULL ? LOCATION_SHORT : raw;
}
function locationFull(value) {
    const raw = String(value || '').trim();
    if (!raw || raw === LOCATION_SHORT) return LOCATION_FULL;
    return raw;
}
const INITIAL_SESSION_TIMEOUT_MS = 8000;

async function fetchWithTimeout(input, init = {}, timeoutMs = INITIAL_SESSION_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(input, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timeoutId);
    }
}

// --- Global state ---
let _badgePollInterval = null;
let _prevCounts = { new_clients: 0, unread_support: 0, unread_bookings: 0, pending_applications_count: 0, unread_notifications: 0, conflicts_count: 0 };
let _badgeViewVersion = 0;
let _notificationCountsInitialized = false;
let _notificationPollSequence = 0;
let _applicationAlertPlayback = null;
let _applicationAlertBlocked = false;
let _applicationAlertQueue = 0;
let _applicationEventSource = null;
let _applicationAlertPlaybackId = 0;
const APPLICATION_SOUND_STORAGE_KEY = 'nomad-admin-application-sound-enabled';
let applicationSoundEnabled = (() => {
    try {
        return localStorage.getItem(APPLICATION_SOUND_STORAGE_KEY) !== 'off';
    } catch {
        return true;
    }
})();
let supportPollInterval = null;
let lastSupportUnread = 0;
let isAdminOffline = !navigator.onLine;
let offlineHeartbeatTimer = null;
let offlineHeartbeatInFlight = false;
let offlineReplayInProgress = false;
let offlineReplayPromise = null;
let lastOfflineIssueSignature = '';
let instructorSaveInProgress = false;
const adminMutationInFlight = new Map();
const applicationAlertAudio = new Audio('/bebe.mp3');
applicationAlertAudio.preload = 'auto';
applicationAlertAudio.volume = 0.85;

// IndexedDB keeps both the last usable view and a durable write queue.  We do
// not use localStorage for records: it is too small and can be cleared by the
// browser without an explicit transaction.
const offlineDb = new Promise((resolve, reject) => {
    const request = indexedDB.open('nomad-admin-offline', 1);
    request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('api-cache');
        db.createObjectStore('operations', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

async function offlineStore(store, key, value) {
    const db = await offlineDb;
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        // `operations` has an inline keyPath (`id`), whereas response cache
        // uses explicit keys. Passing a key to the former causes DataError and
        // was preventing every offline write from entering the queue.
        const objectStore = tx.objectStore(store);
        if (objectStore.keyPath) objectStore.put(value);
        else objectStore.put(value, key);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
    });
}
async function offlineRead(store, key) {
    const db = await offlineDb;
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}
async function replaceOfflineApiCache(snapshot) {
    // A snapshot is useful only when all its parts describe the same server
    // state.  Clearing and replacing the cache in one IndexedDB transaction
    // prevents a new booking list from being paired with yesterday's slots.
    const db = await offlineDb;
    const data = snapshot?.data || {};
    const offlineSnapshot = {
        ...snapshot,
        instructors: data['/instructors'] || [],
        bookings: data['/bookings'] || [],
    };
    return new Promise((resolve, reject) => {
        const tx = db.transaction('api-cache', 'readwrite');
        const store = tx.objectStore('api-cache');
        store.clear();
        Object.entries(data).forEach(([path, value]) => store.put(value, path));
        store.put(offlineSnapshot, 'offline-snapshot');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Не удалось заменить офлайн-снимок'));
    });
}
async function offlineOperations() {
    const db = await offlineDb;
    return new Promise((resolve, reject) => {
        const req = db.transaction('operations', 'readonly').objectStore('operations').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
    });
}
async function removeOfflineOperation(id) {
    const db = await offlineDb;
    return new Promise((resolve, reject) => {
        const tx = db.transaction('operations', 'readwrite');
        tx.objectStore('operations').delete(id);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
    });
}
async function updateOfflineOperation(operation) {
    const db = await offlineDb;
    return new Promise((resolve, reject) => {
        const tx = db.transaction('operations', 'readwrite');
        tx.objectStore('operations').put(operation);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
    });
}
async function persistOfflineIdMappings(idMap = {}, valueMap = {}) {
    const operations = await offlineOperations();
    const remapValue = value => {
        if (Array.isArray(value)) return value.map(remapValue);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapValue(item)]));
        if (typeof value === 'number' && idMap[String(value)] !== undefined) return Number(idMap[String(value)]);
        if (typeof value === 'string' && valueMap[value] !== undefined) return valueMap[value];
        return value;
    };
    for (const operation of operations) {
        const path = operation.path.split('/').map(part => idMap[part] !== undefined ? String(idMap[part]) : part).join('/');
        await updateOfflineOperation({ ...operation, path, body: remapValue(operation.body) });
    }
}
function renderOfflineIssues(operations) {
    const errors = (operations || []).filter(op => op.sync_error);
    const indicator = document.getElementById('offline-issues-status');
    if (!indicator) return;
    indicator.classList.toggle('hidden', errors.length === 0);
    if (!errors.length) {
        indicator.textContent = '';
        indicator.title = '';
        return;
    }
    indicator.textContent = `⚠ ${errors.length}: ошибки синхронизации`;
    indicator.title = errors.map(operation => operation.sync_error).join('\n');
}

function openOfflineIssues() {
    navigateTo('bookings');
    switchBookingTab('conflicts');
}
function setOfflineState(offline) {
    isAdminOffline = offline;
    document.getElementById('offline-status')?.classList.toggle('hidden', !offline);
}

async function waitForOfflineReplay() {
    // Only a real reconnect with queued local operations is ordered. The
    // recurring snapshot never sets this promise and stays fully parallel.
    const pendingReplay = offlineReplayPromise;
    if (pendingReplay) await pendingReplay;
}

function isValidClientPassword(password) {
    return /^[!-~]{6,}$/.test(password) && /[A-Za-z]/.test(password);
}

async function validateOfflineOperation(method, path, body) {
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot) throw new Error('Локальная база ещё не создана. Сначала откройте админку при наличии интернета.');
    if (method === 'POST' && path === '/clients') {
        const phone = String(body?.phone || '').replace(/\D/g, '').slice(-10);
        if (snapshot.clients?.some(client => phone && String(client.phone || '').replace(/\D/g, '').slice(-10) === phone)) {
            throw new Error('Клиент с таким телефоном уже существует');
        }
    }
    if (method === 'POST' && path === '/bookings/manual') {
        const window = snapshot.booking_window || {};
        if ((window.min_date && body.booking_date < window.min_date) || (window.max_date && body.booking_date > window.max_date)) {
            throw new Error(`Дата должна быть в диапазоне ${window.min_date} — ${window.max_date}`);
        }
        const slots = await buildOfflineSlots(body.booking_date, body.service_type, body.transmission, body.instructor_id);
        if (!slots.slots.some(slot => slot.time === body.start_time && slot.is_free)) {
            throw new Error('Выбранный слот уже занят или инструктор не работает в это время');
        }
        // Лимит «2 записи в день» действует только для самостоятельной записи
        // клиента (Telegram-бот и приложение), администратор им не ограничен.
    }
    const certificateBooking = path.match(/^\/bookings\/(-?\d+)\/apply-certificate$/);
    if (method === 'POST' && certificateBooking) {
        const booking = snapshot.bookings?.find(item => String(item.id) === certificateBooking[1]);
        const certificate = snapshot.data?.['/certificates']?.find(item =>
            String(item.code || '').toUpperCase() === String(body?.certificate_code || '').toUpperCase());
        if (!booking) throw new Error('Запись не найдена в локальной базе');
        if (!certificate) throw new Error('Сертификат не найден');
        if (booking.certificate_id) throw new Error('К этой записи уже применён сертификат');
        if (Number(certificate.nominal) !== Number(booking.price)) throw new Error('Номинал сертификата не совпадает с ценой услуги');
        if (certificate.is_used || Number(certificate.remaining) < Number(booking.price)) throw new Error('На сертификате недостаточно средств');
    }
    if (method === 'POST' && path === '/clients/assign-package') {
        const packageItem = snapshot.data?.['/packages']?.find(item => String(item.id) === String(body?.package_id));
        if (!packageItem?.is_available) throw new Error('Этот пакет уже выдан или недоступен');
    }
    if (method === 'POST' && path === '/clients/activate-certificate') {
        const certificate = snapshot.data?.['/certificates']?.find(item =>
            String(item.code || '').toUpperCase() === String(body?.certificate_code || '').toUpperCase());
        if (!certificate) throw new Error('Сертификат не найден');
        if (certificate.is_used || Number(certificate.remaining) <= 0) throw new Error('Сертификат уже использован');
        if (certificate.activated_by_client_id && String(certificate.activated_by_client_id) !== String(body.client_id)) {
            throw new Error('Сертификат уже активирован для другого клиента');
        }
    }
}
function createOperationId() {
    return `${Date.now()}-${crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`;
}

async function queueOfflineOperation(method, path, body, operationId = null) {
    // Read-state telemetry is intentionally not replayed; it has no business
    // value and must never prevent an offline administrative action.
    if (path.includes('/mark-viewed')) return { ok: true, offline: true };
    await validateOfflineOperation(method, path, body);
    const id = operationId || createOperationId();
    const createMatch = method === 'POST' && path.match(/^\/(instructors|clients|packages|certificates|faq|waiting-list)$/);
    const localId = createMatch ? -(Date.now() * 1000 + Math.floor(Math.random() * 1000)) : null;
    let localBody = body ? { ...body } : body;
    let localResult = {};
    let localClientId = null;
    if (path === '/bookings/manual' && body) {
        const snapshot = await offlineRead('api-cache', 'offline-snapshot');
        const phoneDigits = String(body.client_phone || '').replace(/\D/g, '').slice(-10);
        const existingClient = snapshot?.clients?.find(client =>
            (phoneDigits && String(client.phone || '').replace(/\D/g, '').slice(-10) === phoneDigits)
            || (!phoneDigits && body.client_name && client.name === body.client_name));
        localClientId = existingClient?.id ?? -(Date.now() * 1000 + Math.floor(Math.random() * 1000));
        localResult = { local_client_id: localClientId };
    }
    if (path === '/certificates' && localId) {
        const code = `OFF-${String(Math.abs(localId)).slice(-8)}`;
        localBody = { ...localBody, code, remaining: body.nominal, is_used: false, created_at: new Date().toISOString() };
        localResult = { code, nominal: body.nominal };
    }
    if (path === '/packages' && localId) {
        const code = `OFF-PKG-${String(Math.abs(localId)).slice(-6)}`;
        localBody = { ...localBody, code, is_active: true, is_available: true, bonus_exam: true };
        localResult = { code };
    }
    if (path === '/clients' && localBody) {
        // The password is needed only by the durable sync operation. It must
        // never become part of the readable local client database.
        const { password, ...clientRecord } = localBody;
        localBody = { ...clientRecord, bookings_count: 0, packages: [], certificates: [], created_at: new Date().toISOString() };
    }
    const bookingConfirm = path.match(/^\/bookings\/(-?\d+)\/confirm$/);
    if (bookingConfirm && body?.action === 'confirm') {
        localResult = { booking_number: `OFF-${bookingConfirm[1].replace('-', '')}` };
    }
    if (/^\/bookings\/-?\d+\/apply-certificate$/.test(path)) {
        const snapshot = await offlineRead('api-cache', 'offline-snapshot');
        const certificate = snapshot?.data?.['/certificates']?.find(item =>
            String(item.code || '').toUpperCase() === String(body?.certificate_code || '').toUpperCase());
        localResult = { amount: certificate?.remaining ?? certificate?.nominal ?? 0 };
    }
    if (path === '/bookings/check-pending-conflicts') {
        const snapshot = await offlineRead('api-cache', 'offline-snapshot');
        localResult = { merged_count: 0, conflicts_count: snapshot?.data?.['/bookings/conflicts']?.groups?.length || 0 };
    }
    await offlineStore('operations', id, {
        id, method, path, body, local_id: localId, local_client_id: localClientId,
        local_code: localResult.code || null,
        created_at: new Date().toISOString(),
    });
    await applyQueuedMutationToSnapshot(method, path, localBody, localId);
    setOfflineState(true);
    return { ok: true, offline: true, queued_operation_id: id, id: localId, ...localResult };
}

async function applyQueuedMutationToSnapshot(method, path, body, localId = null) {
    const match = path.match(/^\/bookings\/(-?\d+)(?:\/(edit|status|confirm))?$/);
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot) return;
    const supportReply = path.match(/^\/support\/(instructors\/)?dialogs\/(-?\d+)\/reply$/);
    if (supportReply && method === 'POST') {
        const isInstructor = Boolean(supportReply[1]);
        const targetId = Number(supportReply[2]);
        const messages = snapshot.data?.['/support-messages'] || [];
        messages.push({
            id: -(Date.now() * 1000 + Math.floor(Math.random() * 1000)),
            user_id: null,
            client_id: isInstructor ? null : targetId,
            instructor_id: isInstructor ? targetId : null,
            channel: isInstructor ? 'instructor' : 'client',
            sender: 'admin', text: String(body?.text || ''), is_read: false,
            is_admin_read: true, created_at: new Date().toISOString(),
        });
        snapshot.data['/support-messages'] = messages;
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/support-messages', messages);
        return;
    }
    if (match) {
      const booking = snapshot.bookings?.find(item => String(item.id) === match[1]);
      if (!booking) return;
      const previousStatus = booking.status;
      if (method === 'DELETE') booking.status = 'cancelled';
      if (match[2] === 'status' && body?.status) booking.status = body.status;
      if (match[2] === 'confirm' && body?.action) {
        booking.status = body.action === 'confirm' ? 'confirmed' : 'cancelled';
        booking.admin_confirmed = body.action === 'confirm';
        if (body.action === 'confirm' && !booking.booking_number) booking.booking_number = `OFF-${String(booking.id).replace('-', '')}`;
      }
      if (match[2] === 'edit' && body) {
        if (body.new_date) booking.date = body.new_date;
        if (body.new_start_time) {
            booking.start_time = body.new_start_time;
            const duration = booking.service_type === 'exam'
                ? (snapshot.slot_rules?.exam_duration_minutes || 20)
                : (snapshot.slot_rules?.training_duration_minutes || 60);
            booking.end_time = formatMinutes(clampEndMinutes(minutesFromTime(body.new_start_time), duration));
        }
        if (body.new_transmission) booking.transmission = body.new_transmission;
        if (body.new_instructor_id) {
            booking.instructor_id = body.new_instructor_id;
            booking.instructor_name = snapshot.instructors?.find(i => String(i.id) === String(body.new_instructor_id))?.name || booking.instructor_name;
        }
      }
      if (booking.client_id != null && booking.service_type === 'training'
          && ((previousStatus === 'completed') !== (booking.status === 'completed'))) {
          snapshot.bookings.forEach(item => {
              if (String(item.client_id) === String(booking.client_id)) item.completed_visits = null;
          });
      }
      await offlineStore('api-cache', 'offline-snapshot', snapshot);
      await offlineStore('api-cache', '/bookings', snapshot.bookings);
      return;
    }
    const certificateRequestMutation = path.match(/^\/certificate-requests\/(-?\d+)\/confirm$/);
    if (certificateRequestMutation && method === 'POST') {
        const requests = snapshot.data?.['/certificate-requests']?.items || [];
        const requestIndex = requests.findIndex(item => String(item.id) === certificateRequestMutation[1]);
        if (requestIndex >= 0) requests.splice(requestIndex, 1);
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/certificate-requests', snapshot.data['/certificate-requests']);
        return;
    }
    const applyCertificateMutation = path.match(/^\/bookings\/(-?\d+)\/apply-certificate$/);
    if (applyCertificateMutation && method === 'POST') {
        const booking = snapshot.bookings?.find(item => String(item.id) === applyCertificateMutation[1]);
        const certificate = snapshot.data?.['/certificates']?.find(item =>
            String(item.code || '').toUpperCase() === String(body?.certificate_code || '').toUpperCase());
        if (booking && certificate) {
            const amount = Math.min(certificate.remaining ?? certificate.nominal, booking.price ?? booking.base_price ?? 0);
            booking.certificate_id = certificate.id;
            booking.certificate_amount = amount;
            booking.price = Math.max(0, (booking.price ?? booking.base_price ?? 0) - amount);
            booking.payment_status = booking.price === 0 ? 'paid' : 'partial';
            certificate.remaining = Math.max(0, (certificate.remaining ?? certificate.nominal) - amount);
            certificate.is_used = certificate.remaining === 0;
        }
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/bookings', snapshot.bookings);
        await offlineStore('api-cache', '/certificates', snapshot.data?.['/certificates'] || []);
        return;
    }
    if (path === '/bookings/resolve-conflict' && method === 'POST') {
        for (const bookingId of body?.booking_ids || []) {
            const booking = snapshot.bookings?.find(item => String(item.id) === String(bookingId));
            if (!booking) continue;
            booking.status = body.action === 'confirm' ? 'confirmed' : 'cancelled';
            booking.conflict_reason = null;
        }
        const groups = snapshot.data?.['/bookings/conflicts']?.groups || [];
        snapshot.data['/bookings/conflicts'].groups = groups.map(group => ({
            ...group,
            bookings: group.bookings.filter(item => !(body?.booking_ids || []).some(id => String(id) === String(item.id))),
        })).filter(group => group.bookings.length > 1);
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/bookings', snapshot.bookings);
        await offlineStore('api-cache', '/bookings/conflicts', snapshot.data['/bookings/conflicts']);
        return;
    }
    if (path === '/clients/assign-package' && method === 'POST') {
        const client = snapshot.clients?.find(item => String(item.id) === String(body?.client_id));
        const packageItem = snapshot.data?.['/packages']?.find(item => String(item.id) === String(body?.package_id));
        if (client && packageItem) {
            client.packages ||= [];
            client.packages.push({
                package_id: packageItem.id, name: packageItem.name, code: packageItem.code,
                sessions_count: packageItem.sessions_count, remaining_sessions: packageItem.sessions_count,
                remaining_bonus_exams: packageItem.bonus_exam ? 1 : 0, is_active: true,
            });
            Object.assign(packageItem, {
                assigned_client_id: client.id, assigned_client_name: client.name,
                assigned_client_phone: client.phone, is_available: false,
            });
        }
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/clients', snapshot.clients);
        await offlineStore('api-cache', '/packages', snapshot.data?.['/packages'] || []);
        return;
    }
    if (path === '/clients/activate-certificate' && method === 'POST') {
        const client = snapshot.clients?.find(item => String(item.id) === String(body?.client_id));
        const certificate = snapshot.data?.['/certificates']?.find(item =>
            String(item.code || '').toUpperCase() === String(body?.certificate_code || '').toUpperCase());
        if (client && certificate) {
            client.certificates ||= [];
            if (!client.certificates.some(item => item.id === certificate.id)) client.certificates.push({ ...certificate });
            certificate.client_name = client.name;
            certificate.client_phone = client.phone;
            certificate.activated_by_client_id = client.id;
        }
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/clients', snapshot.clients);
        await offlineStore('api-cache', '/certificates', snapshot.data?.['/certificates'] || []);
        return;
    }
    const dayOffMutation = path.match(/^\/instructors\/(-?\d+)\/days-off$/);
    if (dayOffMutation && method === 'PUT') {
        const rows = snapshot.data?.['/instructor-days-off'] || [];
        snapshot.data['/instructor-days-off'] = rows.filter(item => String(item.instructor_id) !== dayOffMutation[1]);
        for (const date of body?.days_off_dates || []) snapshot.data['/instructor-days-off'].push({ instructor_id: Number(dayOffMutation[1]), day_off_date: date });
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/instructor-days-off', snapshot.data['/instructor-days-off']);
        return;
    }
    const scheduleMutation = path.match(/^\/instructors\/(-?\d+)\/daily-schedules(?:\/([^/]+))?$/);
    if (scheduleMutation) {
        const rows = snapshot.data?.['/instructor-daily-schedules'] || [];
        const scheduleDate = scheduleMutation[2] || body?.schedule_date;
        snapshot.data['/instructor-daily-schedules'] = rows.filter(item => !(String(item.instructor_id) === scheduleMutation[1] && item.schedule_date === scheduleDate));
        if (method === 'PUT') snapshot.data['/instructor-daily-schedules'].push({ instructor_id: Number(scheduleMutation[1]), ...body });
        await offlineStore('api-cache', 'offline-snapshot', snapshot);
        await offlineStore('api-cache', '/instructor-daily-schedules', snapshot.data['/instructor-daily-schedules']);
        return;
    }
    const entity = path.match(/^\/(instructors|clients|packages|certificates|faq|waiting-list)(?:\/(-?\d+))?/);
    if (!entity) return;
    const cacheKey = `/${entity[1]}`;
    const cached = snapshot.data?.[cacheKey];
    const items = entity[1] === 'waiting-list' ? cached?.items : cached;
    if (!Array.isArray(items)) return;
    const targetId = entity[2];
    if (method === 'POST' && !targetId) {
        items.unshift({ id: localId, ...body, status: body?.status || (entity[1] === 'waiting-list' ? 'waiting' : undefined), is_active: body?.is_active ?? true });
    } else {
        const index = items.findIndex(item => String(item.id) === String(targetId));
        if (index < 0) return;
        if (method === 'DELETE') items.splice(index, 1);
        else if (method === 'PUT') {
            if (path.endsWith('/status') && body?.action) items[index].status = body.action;
            else Object.assign(items[index], body || {});
        }
    }
    if (entity[1] === 'instructors' && (body?.is_duty || body?.is_lead)) {
        for (const instructor of items) {
            if (String(instructor.id) === String(targetId ?? localId)) continue;
            if (body.is_duty) instructor.is_duty = false;
            if (body.is_lead) instructor.is_lead = false;
        }
    }
    if (method === 'DELETE' && entity[1] === 'instructors') {
        snapshot.bookings = (snapshot.bookings || []).map(item =>
            String(item.instructor_id) === String(targetId)
                ? { ...item, instructor_id: null, instructor_name: null }
                : item
        );
        snapshot.data['/offline-mobile-bookings'] = (snapshot.data?.['/offline-mobile-bookings'] || [])
            .map(item => String(item.instructor_id) === String(targetId)
                ? { ...item, instructor_id: null, instructor_name: null }
                : item);
        snapshot.data['/instructor-days-off'] = (snapshot.data?.['/instructor-days-off'] || [])
            .filter(item => String(item.instructor_id) !== String(targetId));
        snapshot.data['/instructor-daily-schedules'] = (snapshot.data?.['/instructor-daily-schedules'] || [])
            .filter(item => String(item.instructor_id) !== String(targetId));
        snapshot.data['/support-messages'] = (snapshot.data?.['/support-messages'] || [])
            .map(item => String(item.instructor_id) === String(targetId)
                ? { ...item, instructor_id: null, instructor_name: null }
                : item);
    }
    if (method === 'DELETE' && entity[1] === 'clients') {
        snapshot.bookings = (snapshot.bookings || []).filter(item => String(item.client_id) !== String(targetId));
        snapshot.data['/support-messages'] = (snapshot.data?.['/support-messages'] || [])
            .filter(item => String(item.client_id) !== String(targetId));
        const removedCertificateIds = new Set((snapshot.data?.['/certificates'] || [])
            .filter(certificate => String(certificate.activated_by_client_id) === String(targetId)
                || String(certificate.used_by_user_id) === String(targetId))
            .map(certificate => String(certificate.id)));
        snapshot.data['/certificates'] = (snapshot.data?.['/certificates'] || [])
            .filter(certificate => !removedCertificateIds.has(String(certificate.id)));
        const certificateRequests = snapshot.data?.['/certificate-requests'];
        if (Array.isArray(certificateRequests?.items)) {
            certificateRequests.items = certificateRequests.items.filter(request =>
                String(request.client_id) !== String(targetId)
                && !removedCertificateIds.has(String(request.matched_certificate_id)));
        }
        snapshot.data['/packages'] = (snapshot.data?.['/packages'] || [])
            .filter(packageItem => String(packageItem.assigned_client_id) !== String(targetId));
    }
    if (entity[1] === 'instructors') snapshot.instructors = items;
    if (entity[1] === 'clients') snapshot.clients = items;
    await offlineStore('api-cache', 'offline-snapshot', snapshot);
    await offlineStore('api-cache', cacheKey, cached);
    if (method === 'DELETE' && ['instructors', 'clients'].includes(entity[1])) {
        await offlineStore('api-cache', '/bookings', snapshot.bookings);
        await offlineStore('api-cache', '/support-messages', snapshot.data['/support-messages']);
        if (entity[1] === 'clients') {
            await offlineStore('api-cache', '/certificates', snapshot.data['/certificates']);
            await offlineStore('api-cache', '/certificate-requests', snapshot.data['/certificate-requests']);
            await offlineStore('api-cache', '/packages', snapshot.data['/packages']);
        }
    }
}
async function syncOfflineOperations() {
    const operations = await offlineOperations();
    if (!operations.length) return true;
    if (isAdminOffline) return false;
    const res = await fetch(`${API}/offline-sync`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify(operations),
    });
    if (!res.ok) throw new Error('Не удалось синхронизировать офлайн-изменения');
    const data = await res.json();
    const byId = new Map(operations.map(op => [op.id, op]));
    for (const result of data.results || []) {
        if (result.status === 'ok') await removeOfflineOperation(result.id);
        if (result.status === 'error') {
            const original = byId.get(result.id);
            if (original) await updateOfflineOperation({
                ...original, sync_error: result.detail || 'Сервер не принял изменение',
                last_sync_attempt: new Date().toISOString(),
            });
        }
    }
    await persistOfflineIdMappings(data.local_id_map || {}, data.local_value_map || {});
    const failed = (data.results || []).filter(r => r.status === 'error');
    const current = await offlineOperations();
    renderOfflineIssues(current);
    const signature = failed.map(r => `${r.id}:${r.detail || ''}`).join('|');
    if (failed.length) {
        if (signature !== lastOfflineIssueSignature) {
            lastOfflineIssueSignature = signature;
            showToast(`${failed.length} офлайн-записей требуют внимания`, 'error');
        }
        return false;
    }
    lastOfflineIssueSignature = '';
    if (operations.length) showToast('Офлайн-изменения синхронизированы');
    return true;
}
async function heartbeat() {
    // Do not stack a second expensive snapshot while a slow network request
    // from the previous heartbeat is still running.
    if (offlineHeartbeatInFlight) return;
    offlineHeartbeatInFlight = true;
    try {
        const res = await fetchWithTimeout(
            `${API}/check-session`,
            { credentials: 'include', cache: 'no-store' },
            INITIAL_SESSION_TIMEOUT_MS,
        );
        if (res.status === 401) {
            showLogin('Сессия завершена. Войдите снова.');
            return;
        }
        if (!res.ok) throw new Error(`Проверка соединения вернула ${res.status}`);
        setOfflineState(false);
        const queuedBeforeHeartbeat = await offlineOperations();
        if (queuedBeforeHeartbeat.length) {
            offlineReplayInProgress = true;
            offlineReplayPromise = (async () => {
                const syncCompleted = await syncOfflineOperations();
                const operationsQueuedDuringSync = (await offlineOperations()).length > 0;
                // Выгруженные изменения меняют данные на сервере.
                if (syncCompleted) invalidateApiGetCache();
                if (syncCompleted && !operationsQueuedDuringSync) await refreshOfflineSnapshot();
            })().catch((error) => {
                console.error('Не удалось синхронизировать офлайн-изменения', error);
            });
            try {
                await offlineReplayPromise;
            } finally {
                offlineReplayInProgress = false;
                offlineReplayPromise = null;
                setOfflineState(false);
            }
        } else {
            // The one-minute snapshot is an atomic background cache replacement.
            // It neither blocks nor reroutes current online admin actions.
            await refreshOfflineSnapshot();
        }
    } catch (error) {
        // navigator.onLine is only a browser hint: it can stay true while
        // the route to the admin API is unavailable.
        setOfflineState(true);
        console.warn('Проверка соединения с админкой не прошла, включён офлайн-режим', error);
    } finally {
        offlineHeartbeatInFlight = false;
    }
}
function startOfflineMonitoring() {
    heartbeat();
    offlineOperations().then(renderOfflineIssues).catch(() => {});
    if (offlineHeartbeatTimer) clearInterval(offlineHeartbeatTimer);
    // The browser's offline event reacts immediately. This one-minute request
    // is its fallback when a network path disappears without changing
    // navigator.onLine. Скрытая вкладка не обновляет офлайн-копию: это 50 КБ
    // трафика, который никто не видит.
    offlineHeartbeatTimer = setInterval(() => { if (!document.hidden) heartbeat(); }, 60000);
    window.addEventListener('online', heartbeat);
    window.addEventListener('offline', () => setOfflineState(true));
    // Возврат к панели: сразу проверяем связь и обновляем значки, не дожидаясь
    // следующего тика таймеров.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        heartbeat();
        pollNotificationCounts();
    });
}

async function refreshOfflineSnapshot() {
    // Replace the old snapshot only after a complete fresh copy has arrived.
    // Do not merge endpoint-by-endpoint: stale keys must not survive a
    // reconnection or a recurring one-minute refresh.
    if (isAdminOffline) return;
    try {
        const res = await fetch(`${API}/offline-snapshot`, { credentials: 'include', cache: 'no-store' });
        if (!res.ok) throw new Error('Не удалось получить полный офлайн-снимок');
        const snapshot = await res.json();
        const requiredPaths = ['/bookings', '/instructors', '/instructor-daily-schedules',
            '/instructor-days-off', '/offline-mobile-bookings', '/settings/exam-sensors',
            '/support-dialogs', '/support-messages'];
        const hasRequiredData = snapshot?.version >= 15 && requiredPaths.every(path => snapshot.data[path] !== undefined);
        if (!snapshot?.booking_window || !snapshot?.slot_rules || !snapshot?.data || !hasRequiredData) {
            throw new Error('Сервер вернул неполный офлайн-снимок');
        }
        await replaceOfflineApiCache(snapshot);
    } catch (error) {
        // Keep the previous complete snapshot if a new one failed.  It is
        // never mixed with a partial refresh and is replaced on the next
        // successful one-minute cycle.
        console.warn('Офлайн-снимок не обновлён:', error);
    }
}

function minutesFromTime(value) {
    const [hours, minutes] = String(value || '00:00').slice(0, 5).split(':').map(Number);
    return hours * 60 + minutes;
}
// График «до 00:00» приходит как 00:00 и означает конец суток, а не начало дня.
function scheduleEndMinutes(value) {
    const minutes = minutesFromTime(value);
    return minutes === 0 ? 24 * 60 : minutes;
}
// time(24, 0) в Python не существует: сервер хранит конец занятия за полночь как 23:59.
const LAST_MINUTE_OF_DAY = 23 * 60 + 59;
function formatMinutes(value) {
    return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}
function clampEndMinutes(startMinutes, duration) {
    return Math.min(startMinutes + duration, LAST_MINUTE_OF_DAY);
}
function currentKzClock() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).reduce((out, part) => ({ ...out, [part.type]: part.value }), {});
    return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
async function buildOfflineSlots(bookingDate, serviceType, transmission, selectedInstructorId, instructorGender = 'any') {
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot?.instructors || !snapshot?.bookings) {
        throw new Error('Нет локальной копии расписания. Сначала откройте админку при наличии интернета.');
    }
    // There is deliberately no fetch in this function. Every field change in
    // the offline manual-booking form reads the temporary local database and
    // recalculates only the requested instructor/date/КПП view.
    const rules = snapshot.slot_rules || {};
    const trainingDuration = rules.training_duration_minutes || 60;
    const examDuration = rules.exam_duration_minutes || 20;
    const duration = serviceType === 'exam' ? examDuration : trainingDuration;
    const capacity = rules.capacity || 6;
    const examSensorCapacity = Number.isInteger(rules.exam_sensor_capacity)
        ? rules.exam_sensor_capacity : 1;
    // Both services consume one gearbox pool; sensors can move between automatics.
    const vehicleCapacities = rules.vehicle_capacity_by_transmission || {};
    const hasFleetCapacityData = Object.prototype.hasOwnProperty.call(rules, 'has_available_fleet');
    const vehicleCapacity = hasFleetCapacityData
        ? Number(vehicleCapacities[transmission] || 0)
        : capacity;
    const location = locationFull(rules.location);
    const mobileBookings = snapshot.data?.['/offline-mobile-bookings'] || [];
    const allBookings = [...snapshot.bookings, ...mobileBookings];
    const activeBookings = allBookings.filter(booking => {
        const statuses = booking.is_mobile
            ? ['pending', 'planned', 'confirmed', 'in_progress']
            : ['pending', 'cancellation_pending', 'reschedule_pending', 'planned', 'confirmed', 'in_progress'];
        return booking.date === bookingDate && statuses.includes(booking.status);
    });
    const allInstructors = snapshot.instructors.filter(instructor => instructor.is_active !== false);
    const genderPreference = selectedInstructorId ? 'any' : instructorGender;
    const instructors = selectedInstructorId
        ? allInstructors.filter(instructor => String(instructor.id) === String(selectedInstructorId))
        : allInstructors.filter(instructor =>
            genderPreference === 'any' || String(instructor.gender || 'any').toLowerCase() === genderPreference
        );
    const dailySchedules = new Map((snapshot.data?.['/instructor-daily-schedules'] || []).map(item => [
        `${item.instructor_id}:${item.schedule_date}`, item,
    ]));
    const daysOff = new Set((snapshot.data?.['/instructor-days-off'] || []).map(item =>
        `${item.instructor_id}:${item.day_off_date}`
    ));
    const weekdayNames = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
    const targetWeekday = weekdayNames[new Date(`${bookingDate}T12:00:00`).getDay()];
    const isOverlapping = (start, end, otherStart, otherEnd) => start < otherEnd && end > otherStart;
    const bookingEnd = booking => minutesFromTime(booking.end_time || formatMinutes(clampEndMinutes(
        minutesFromTime(booking.start_time), booking.service_type === 'exam' ? examDuration : trainingDuration
    )));
    const scheduleFor = instructor => {
        const key = `${instructor.id}:${bookingDate}`;
        const daily = dailySchedules.get(key);
        if (daily?.is_day_off || (!daily && daysOff.has(key))) return null;
        const start = daily?.working_hours_start || instructor.working_hours_start;
        const end = daily?.working_hours_end || instructor.working_hours_end;
        if (!start || !end) return null;
        return {
            start: minutesFromTime(start), end: scheduleEndMinutes(end),
            // A per-day row fully overrides lunch. Null means no lunch for
            // that date, matching get_effective_schedule on the server.
            lunchStart: daily ? daily.lunch_start : instructor.lunch_start,
            lunchEnd: daily ? daily.lunch_end : instructor.lunch_end,
        };
    };
    const schedules = new Map(instructors.map(instructor => [instructor.id, scheduleFor(instructor)]));
    const validSchedules = [...schedules.values()].filter(Boolean);
    if (!validSchedules.length) {
        return { date: bookingDate, service_type: serviceType, transmission, instructor_id: selectedInstructorId || null, slots: [], offline: true };
    }
    const now = currentKzClock();
    const startHour = Math.min(...validSchedules.map(schedule => Math.floor(schedule.start / 60)));
    // У админа расширенные права: сетка идёт до конца графика инструктора,
    // без ограничения 21:00 и без ограничения экзамена 20:00.
    const lastScheduleMinutes = Math.max(...validSchedules.map(schedule => schedule.end));
    const lastStart = Math.min(lastScheduleMinutes, LAST_MINUTE_OF_DAY);
    if (bookingDate === now.date && now.minutes > lastScheduleMinutes) {
        return { date: bookingDate, service_type: serviceType, transmission, instructor_id: selectedInstructorId || null, slots: [], offline: true };
    }
    const slots = [];
    for (let start = startHour * 60; start <= lastStart; start += duration) {
        const end = clampEndMinutes(start, duration);
        if (bookingDate === now.date && start <= now.minutes) continue;
        const busyIds = new Set(activeBookings
            .filter(booking => isOverlapping(start, end, minutesFromTime(booking.start_time), bookingEnd(booking)))
            .map(booking => String(booking.instructor_id))
        );
        const peakUsage = bookings => {
            const events = [];
            for (const booking of bookings) {
                const busyStart = Math.max(start, minutesFromTime(booking.start_time));
                const busyEnd = Math.min(end, bookingEnd(booking));
                if (busyStart < busyEnd) events.push([busyStart, 1], [busyEnd, -1]);
            }
            events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
            let current = 0, peak = 0;
            for (const [, delta] of events) {
                current += delta;
                peak = Math.max(peak, current);
            }
            return peak;
        };
        const bookedAtLocation = peakUsage(activeBookings.filter(booking => booking.location === location));
        const bookedCompatibleVehicles = peakUsage(activeBookings.filter(booking =>
            booking.transmission === transmission
        ));
        const bookedExamSensors = peakUsage(activeBookings.filter(booking =>
            booking.service_type === 'exam'
        ));
        const slotBookings = activeBookings.filter(booking =>
            (!selectedInstructorId || String(booking.instructor_id) === String(selectedInstructorId))
            && isOverlapping(start, end, minutesFromTime(booking.start_time), bookingEnd(booking))
        );
        const instructorIsAvailable = (instructor, allowDuty) => {
            if (instructor.is_duty && !allowDuty) return false;
            if (busyIds.has(String(instructor.id))) return false;
            if (!['both', serviceType].includes(String(instructor.lesson_type || 'both'))) return false;
            if (transmission === 'manual' && !['manual', 'both'].includes(instructor.transmission)) return false;
            if (transmission === 'automatic' && !['automatic', 'both'].includes(instructor.transmission)) return false;
            if (String(instructor.days_off || '').split(',').map(day => day.trim()).includes(targetWeekday)) return false;
            const schedule = schedules.get(instructor.id);
            if (!schedule || schedule.start > start || schedule.end < start) return false;
            const lunchStart = minutesFromTime(schedule.lunchStart);
            const lunchEnd = minutesFromTime(schedule.lunchEnd);
            const hasLunch = schedule.lunchStart && schedule.lunchEnd && lunchStart !== lunchEnd
                && !(lunchStart === 0 && lunchEnd === 0);
            return !hasLunch || !isOverlapping(start, end, lunchStart, lunchEnd);
        };
        let available = instructors.filter(instructor => instructorIsAvailable(instructor, Boolean(selectedInstructorId)));
        if (!selectedInstructorId) {
            available = available.filter(instructor => !instructor.is_duty);
            if (!available.length) {
                available = instructors.filter(instructor => instructorIsAvailable(instructor, true)).slice(0, 1);
            }
        }
        const availableIds = available.map(instructor => instructor.id);
        slots.push({
            time: formatMinutes(start), end_time: formatMinutes(end),
            bookings: slotBookings.map(booking => ({
                client: booking.client_name || 'Клиент', instructor: booking.instructor_name || '—',
                instructor_id: booking.instructor_id, status: booking.status,
            })),
            booked_count: bookedCompatibleVehicles, capacity: vehicleCapacity,
            available_instructors_count: availableIds.length,
            available_instructor_ids: availableIds,
            recommended_instructor_id: availableIds[0] || null,
            is_free: availableIds.length > 0
                && (serviceType !== 'exam' || transmission === 'automatic')
                && (serviceType !== 'exam' || bookedExamSensors < examSensorCapacity)
                && bookedAtLocation < capacity
                && bookedCompatibleVehicles < vehicleCapacity,
        });
    }
    return { date: bookingDate, service_type: serviceType, transmission, instructor_id: selectedInstructorId || null, slots, offline: true };
}

async function offlineBookingList(path) {
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot?.bookings) return null;
    const operations = await offlineOperations();
    const items = [...snapshot.bookings];
    for (const operation of operations.filter(op => op.path === '/bookings/manual' && op.body)) {
        const body = operation.body;
        const existing = items.find(b => b.source === 'offline' && b.date === body.booking_date
            && String(b.start_time).slice(0, 5) === body.start_time && String(b.instructor_id || '') === String(body.instructor_id || ''));
        const instructor = snapshot.instructors?.find(i => String(i.id) === String(body.instructor_id));
        const item = existing || {
            id: `offline-${operation.id}`, source: 'offline', client_name: body.client_name || body.client_phone || 'Клиент',
            client_phone: body.client_phone || '', instructor_id: body.instructor_id,
            instructor_name: instructor?.name || 'Назначается', service_type: body.service_type,
            transmission: body.transmission, location: locationFull(body.location), date: body.booking_date,
            start_time: body.start_time, end_time: formatMinutes(clampEndMinutes(minutesFromTime(body.start_time), body.service_type === 'exam' ? 20 : 60)),
            status: 'confirmed', price: body.service_type === 'exam' ? 3500 : 7000,
        };
        if (!existing) items.push(item);
        if (operation.sync_error) {
            item.status = 'conflict';
            item.conflict_reason = `Офлайн-запись не синхронизирована: ${operation.sync_error}`;
        }
    }
    const query = new URLSearchParams(path.split('?')[1] || '');
    const statuses = query.get('status')?.split(',').filter(Boolean);
    const filtered = items.filter(item => {
        if (statuses && !statuses.includes(item.status)) return false;
        if (query.get('date_from') && item.date < query.get('date_from')) return false;
        if (query.get('date_to') && item.date > query.get('date_to')) return false;
        return true;
    });
    return filtered.sort((a, b) => `${a.date} ${a.start_time}`.localeCompare(`${b.date} ${b.start_time}`));
}

async function offlineDerivedRead(path) {
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot) return undefined;
    const localBookings = snapshot.bookings || [];
    if (path === '/dashboard') {
        const today = currentKzClock().date;
        const weekAgo = addKzDays(today, -7);
        const monthAgo = addKzDays(today, -30);
        const completedRevenue = from => localBookings
            .filter(item => item.status === 'completed' && item.date >= from)
            .reduce((sum, item) => sum + Number(item.price || 0), 0);
        return {
            revenue_today: localBookings.filter(item => item.status === 'completed' && item.date === today)
                .reduce((sum, item) => sum + Number(item.price || 0), 0),
            revenue_week: completedRevenue(weekAgo), revenue_month: completedRevenue(monthAgo),
            total_bookings: localBookings.length,
            cancelled: localBookings.filter(item => item.status === 'cancelled').length,
            no_shows: localBookings.filter(item => item.status === 'no_show').length,
            clients_count: snapshot.clients?.length || 0,
            instructors_count: snapshot.instructors?.length || 0,
        };
    }
    if (path === '/analytics/heatmap') {
        const grouped = new Map();
        for (const booking of localBookings.filter(item => ['confirmed', 'completed'].includes(item.status))) {
            const hour = Number(String(booking.start_time || '00:00').slice(0, 2));
            const key = `${booking.date}:${hour}`;
            grouped.set(key, (grouped.get(key) || 0) + 1);
        }
        const dayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
        return [...grouped.entries()].map(([key, count]) => {
            const separator = key.lastIndexOf(':');
            const date = key.slice(0, separator);
            return { date, hour: Number(key.slice(separator + 1)), count,
                day_name: dayNames[new Date(`${date}T12:00:00`).getDay()] };
        }).sort((a, b) => `${a.date}:${a.hour}`.localeCompare(`${b.date}:${b.hour}`));
    }
    if (path.startsWith('/analytics/instructor-load')) {
        const range = instructorLoadRangeFromPath(path);
        const counts = new Map();
        for (const booking of localBookings.filter(item =>
            item.date >= range.from && item.date <= range.to && ['confirmed', 'completed'].includes(item.status))) {
            const name = booking.instructor_name || '—';
            counts.set(name, (counts.get(name) || 0) + 1);
        }
        return [...counts.entries()].map(([name, bookings]) => ({ name, bookings }))
            .sort((a, b) => b.bookings - a.bookings);
    }
    if (path === '/analytics/booking-sources') {
        const counts = { telegram: 0, mobile: 0, manual: 0 };
        for (const booking of localBookings) {
            const source = String(booking.source || '').toLowerCase();
            if (source === 'telegram') counts.telegram += 1;
            else if (source === 'mobile') counts.mobile += 1;
            else if (['manual', 'admin', 'admin_offline', 'offline'].includes(source)) counts.manual += 1;
        }
        const total = localBookings.length;
        const item = key => ({ count: counts[key], percent: total ? Math.round(counts[key] * 1000 / total) / 10 : 0 });
        return { total, telegram: item('telegram'), mobile: item('mobile'), manual: item('manual'),
            unknown: Math.max(0, total - counts.telegram - counts.mobile - counts.manual) };
    }
    if (path === '/notification-counts') {
        return { ...(snapshot.data?.['/notification-counts'] || {}),
            pending_applications_count: localBookings.filter(item => ['pending', 'cancellation_pending', 'reschedule_pending'].includes(item.status)).length,
            conflicts_count: localBookings.filter(item => ['conflict', 'disputed'].includes(item.status)).length };
    }
    if (path === '/booking-window') return snapshot.booking_window;
    if (path.startsWith('/clients/search?')) {
        const query = (new URLSearchParams(path.split('?')[1]).get('q') || '').toLowerCase();
        return (snapshot.clients || []).filter(c => `${c.name} ${c.phone || ''}`.toLowerCase().includes(query)).slice(0, 10);
    }
    if (path.startsWith('/clients/') && path.endsWith('/bookings')) {
        const clientId = path.split('/')[2];
        return (snapshot.bookings || []).filter(b => String(b.client_id) === clientId).map(b => ({
            ...b,
            booking_date: b.booking_date || b.date,
            certificate_code: snapshot.data?.['/certificates']?.find(c => String(c.id) === String(b.certificate_id))?.code || null,
        }));
    }
    if (path.startsWith('/clients/') && path.endsWith('/history')) {
        const clientId = path.split('/')[2];
        return (snapshot.bookings || []).filter(b => String(b.client_id) === clientId).map(b => ({
            type: 'booking', icon: '📅', title: `Запись: ${b.status}`, date: b.created_at || b.date,
            description: `${b.date} ${String(b.start_time).slice(0, 5)} · ${b.instructor_name || '—'}`,
            status: b.status,
        }));
    }
    if (path === '/support/dialogs' || path === '/support/instructors/dialogs') {
        const isInstructor = path.includes('/instructors/');
        const key = isInstructor ? 'instructor_id' : 'client_id';
        const rows = (snapshot.data?.['/support-messages'] || []).filter(m => m[key]);
        // Последнее сообщение берём по времени: офлайн-ответ админа тоже лежит здесь.
        const lastByPerson = new Map();
        rows.forEach(message => {
            const id = String(message[key]);
            const previous = lastByPerson.get(id);
            if (!previous || String(message.created_at) >= String(previous.created_at)) lastByPerson.set(id, message);
        });
        // Имена и телефоны приходят в снимке: без них диалог выглядел бы безликим.
        const people = isInstructor
            ? (snapshot.instructors || []).map(person => ({ ...person, user_id: person.id }))
            : (snapshot.data?.['/support-dialogs'] || []);
        const ids = isInstructor
            ? people.map(person => person.user_id)
            : [...new Set([...people.map(dialog => dialog.user_id), ...[...lastByPerson.keys()].map(Number)])];
        return ids.map(id => {
            const last = lastByPerson.get(String(id));
            const person = people.find(p => String(p.user_id ?? p.id) === String(id)) || {};
            const unread = rows.filter(message => String(message[key]) === String(id)
                && message.sender === (isInstructor ? 'instructor' : 'user')
                && !message.is_admin_read).length;
            return { user_id: id, user_name: person.user_name || person.name || 'Пользователь',
                user_phone: person.user_phone || person.phone || '',
                telegram_id: person.telegram_id, telegram_username: person.telegram_username,
                last_message: last?.text || person.last_message || (isInstructor ? 'Можно написать инструктору' : ''),
                last_message_at: last?.created_at || person.last_message_at || null,
                unread_from_user: unread, has_new: unread > 0,
                channel: last?.channel || person.channel,
                support_chat_is_open: person.support_chat_is_open };
        }).sort((a, b) => String(b.last_message_at || '').localeCompare(String(a.last_message_at || '')));
    }
    const dialogMatch = path.match(/^\/support\/(?:instructors\/)?dialogs\/(\d+)$/);
    if (dialogMatch) {
        const isInstructor = path.includes('/instructors/');
        const key = isInstructor ? 'instructor_id' : 'client_id';
        const people = isInstructor
            ? (snapshot.instructors || []).map(person => ({ ...person, user_id: person.id }))
            : (snapshot.data?.['/support-dialogs'] || []);
        const user = people.find(p => String(p.user_id ?? p.id) === dialogMatch[1]) || {};
        return { user: { id: Number(dialogMatch[1]), name: user.user_name || user.name || 'Пользователь',
                phone: user.user_phone || user.phone || '',
                telegram_id: user.telegram_id,
                support_chat_is_open: user.support_chat_is_open },
            messages: (snapshot.data?.['/support-messages'] || []).filter(m => String(m[key]) === dialogMatch[1])
                .map(m => ({ ...m, sender: isInstructor && m.sender !== 'admin' ? 'user' : m.sender })),
            recent_bookings: isInstructor ? [] : localBookings.filter(b => String(b.client_id) === dialogMatch[1]).slice(-10).reverse()
                .map(b => ({ id: b.id, booking_date: b.date, start_time: String(b.start_time).slice(0, 5),
                    service_type: b.service_type, status: b.status, price: b.price })) };
    }
    const daysOffMatch = path.match(/^\/instructors\/(-?\d+)\/days-off$/);
    if (daysOffMatch) return (snapshot.data?.['/instructor-days-off'] || [])
        .filter(x => String(x.instructor_id) === daysOffMatch[1])
        .map(x => ({ id: x.id, date: x.date || x.day_off_date }));
    const schedulesMatch = path.match(/^\/instructors\/(-?\d+)\/daily-schedules$/);
    if (schedulesMatch) return (snapshot.data?.['/instructor-daily-schedules'] || []).filter(x => String(x.instructor_id) === schedulesMatch[1]);
    const matchingMatch = path.match(/^\/waiting-list\/matching\/(\d+)$/);
    if (matchingMatch) {
        const booking = (snapshot.bookings || []).find(item => String(item.id) === matchingMatch[1]);
        const waiting = snapshot.data?.['/waiting-list']?.items || [];
        if (!booking) return { items: [] };
        return { items: waiting.filter(item => item.status === 'waiting'
            && (!item.desired_date || item.desired_date === booking.date)
            && (!item.transmission || item.transmission === booking.transmission)
            && (!item.instructor_id || String(item.instructor_id) === String(booking.instructor_id))) };
    }
    const textMatch = path.match(/^\/bookings\/(\d+)\/(?:card-text|copy-text|reminder-text)$/);
    if (textMatch) {
        const booking = (snapshot.bookings || []).find(item => String(item.id) === textMatch[1]);
        if (!booking) return { text: '' };
        if (path.endsWith('/reminder-text')) {
            const transmission = booking.transmission === 'manual' ? 'Механика' : 'Автомат';
            const service = booking.service_type === 'training' ? 'Обучение вождению' : 'Пробный экзамен';
            return { text: `🔔 Напоминание о записи!\nВаше занятие уже через 1 час.\n📋 Номер записи: ${booking.booking_number || '—'}\n📍 Адрес: ${booking.location || '—'}\n⏰ Время: ${String(booking.start_time || '').slice(0, 5)}\n🚗 Программа: ${service} (${transmission})\n👨‍🏫 Инструктор: ${booking.instructor_name || 'Не назначен'}\n💵 Оплатить занятие можно наличными или через Kaspi QR.\n⏱️ Пожалуйста, не опаздывайте.\n🚦 Хорошего занятия!` };
        }
        return { text: `${booking.date} ${String(booking.start_time).slice(0, 5)}–${String(booking.end_time).slice(0, 5)}\n${booking.client_name || 'Клиент'}\n${booking.instructor_name || '—'}\n${booking.location || ''}` };
    }
    return undefined;
}

// --- Escape HTML ---
function escapeHtml(str) {
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g, '&#39;');
}

// Completed driving lessons only. A missing value is unknown, not zero.
function visitCountBadge(value) {
    const known = Number.isInteger(value) && value >= 0;
    const label = known
        ? `Завершённых занятий по вождению: ${value}${isAdminOffline ? ' (на момент синхронизации)' : ''}`
        : 'Количество посещений недоступно';
    return `<span class="visit-count" title="${label}" aria-label="${label}">${known ? value : '—'} <span aria-hidden="true">пос.</span></span>`;
}

// --- Notification Badge ---
function updateNavBadge(page, count) {
    const btn = document.querySelector(`.nav-item[data-page="${page}"]`);
    if (!btn) return;
    let badge = btn.querySelector('.nav-badge');
    if (count > 0) {
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'nav-badge';
            btn.appendChild(badge);
        }
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.classList.add('nav-badge-pulse');
    } else if (badge) {
        badge.remove();
    }
}

function waitForApplicationAlertEnd() {
    return new Promise((resolve) => {
        const finish = () => {
            applicationAlertAudio.removeEventListener('ended', finish);
            applicationAlertAudio.removeEventListener('error', finish);
            applicationAlertAudio.removeEventListener('pause', finish);
            resolve();
        };
        applicationAlertAudio.addEventListener('ended', finish, { once: true });
        applicationAlertAudio.addEventListener('error', finish, { once: true });
        applicationAlertAudio.addEventListener('pause', finish, { once: true });
    });
}

function stopApplicationAlert() {
    _applicationAlertPlaybackId += 1;
    _applicationAlertQueue = 0;
    applicationAlertAudio.pause();
    applicationAlertAudio.currentTime = 0;
    _applicationAlertPlayback = null;
}

function updateApplicationSoundToggle() {
    const button = document.getElementById('application-sound-toggle');
    if (!button) return;
    button.textContent = !applicationSoundEnabled ? '🔇' : (_applicationAlertBlocked ? '🔈!' : '🔊');
    button.setAttribute('aria-pressed', String(applicationSoundEnabled));
    button.setAttribute('aria-label', applicationSoundEnabled ? 'Выключить звук новых заявок' : 'Включить звук новых заявок');
    button.title = applicationSoundEnabled ? 'Звук новых заявок включён. Нажмите, чтобы выключить.' : 'Звук новых заявок выключен. Нажмите, чтобы включить.';
    if (_applicationAlertBlocked && applicationSoundEnabled) {
        button.title = 'Браузер заблокировал звук. Нажмите, чтобы включить и услышать сигнал.';
        button.setAttribute('aria-label', button.title);
    }
}

function toggleApplicationSound() {
    if (applicationSoundEnabled && _applicationAlertBlocked) {
        _applicationAlertBlocked = false;
        updateApplicationSoundToggle();
        void drainApplicationAlerts();
        return;
    }
    applicationSoundEnabled = !applicationSoundEnabled;
    try {
        localStorage.setItem(APPLICATION_SOUND_STORAGE_KEY, applicationSoundEnabled ? 'on' : 'off');
    } catch {
        // Если хранилище браузера недоступно, переключатель работает до обновления страницы.
    }
    if (!applicationSoundEnabled) { _applicationAlertBlocked = false; stopApplicationAlert(); }
    updateApplicationSoundToggle();
}

function playNewApplicationAlert() {
    if (!applicationSoundEnabled) return;
    // Each new application gets three consecutive sound plays.
    _applicationAlertQueue += 3;
    void drainApplicationAlerts();
}

async function drainApplicationAlerts() {
    if (!applicationSoundEnabled || _applicationAlertPlayback || !_applicationAlertQueue) return;
    const playbackId = ++_applicationAlertPlaybackId;
    const playback = (async () => {
        while (_applicationAlertQueue > 0 && playbackId === _applicationAlertPlaybackId && applicationSoundEnabled) {
            try {
                applicationAlertAudio.currentTime = 0;
                await applicationAlertAudio.play();
                _applicationAlertQueue -= 1;
                _applicationAlertBlocked = false;
                updateApplicationSoundToggle();
                await waitForApplicationAlertEnd();
            } catch (error) {
                if (error.name === 'NotAllowedError') {
                    _applicationAlertBlocked = true;
                    updateApplicationSoundToggle();
                    showToast('Браузер заблокировал звук заявки. Нажмите на значок звука, чтобы включить сигнал.', 'error');
                } else {
                    showToast('Не удалось воспроизвести звук заявки. Проверьте звук на устройстве.', 'error');
                }
                break;
            }
        }
    })();
    _applicationAlertPlayback = playback;
    try { await playback; }
    finally {
        if (playbackId === _applicationAlertPlaybackId) _applicationAlertPlayback = null;
    }
}

function startApplicationEvents() {
    if (_applicationEventSource) _applicationEventSource.close();
    const source = new EventSource('/api/admin/booking-events');
    _applicationEventSource = source;
    source.addEventListener('application', () => {
        playNewApplicationAlert();
        updateApplicationsAttention(true);
        pollNotificationCounts();
        if (document.getElementById('page-bookings')?.classList.contains('active')
            && currentBookingTab === 'applications') loadBookings();
    });
}
function stopApplicationEvents() {
    if (_applicationEventSource) _applicationEventSource.close();
    _applicationEventSource = null;
}

// Retry a blocked alert after the next user gesture.
function retryBlockedApplicationAlert(event) {
    if (!_applicationAlertBlocked || !applicationSoundEnabled) return;
    if (event.target?.closest?.('#application-sound-toggle')) return;
    _applicationAlertBlocked = false;
    updateApplicationSoundToggle();
    void drainApplicationAlerts();
}
document.addEventListener('pointerdown', retryBlockedApplicationAlert);
document.addEventListener('keydown', retryBlockedApplicationAlert);

function resetApplicationAlertState() {
    _applicationAlertBlocked = false;
    updateApplicationSoundToggle();
    _notificationCountsInitialized = false;
    _notificationPollSequence += 1;
    stopApplicationAlert();
}

async function pollNotificationCounts() {
    try {
        const requestViewVersion = _badgeViewVersion;
        const requestSequence = ++_notificationPollSequence;
        const counts = await apiGet('/notification-counts');
        if (!counts) return;
        // Ignore a response which was requested before a tab was marked read.
        // Otherwise a stale polling response can recreate a cleared badge.
        if (requestViewVersion !== _badgeViewVersion || requestSequence !== _notificationPollSequence) return;
        const pendingApplicationsCount = counts.pending_applications_count || 0;
        const hasNewApplication = _notificationCountsInitialized
            && pendingApplicationsCount > (_prevCounts.pending_applications_count || 0);
        const clientsBtn = document.querySelector('.nav-item[data-page="clients"] .nav-badge');
        if (counts.new_clients > _prevCounts.new_clients && clientsBtn) {
            clientsBtn.classList.remove('nav-badge-pulse');
            void clientsBtn.offsetWidth;
            clientsBtn.classList.add('nav-badge-pulse');
        }
        const supportBtn = document.querySelector('.nav-item[data-page="support"] .nav-badge');
        if (counts.unread_support > _prevCounts.unread_support && supportBtn) {
            supportBtn.classList.remove('nav-badge-pulse');
            void supportBtn.offsetWidth;
            supportBtn.classList.add('nav-badge-pulse');
        }
        const bookingsAttention = (counts.pending_applications_count || 0) + (counts.conflicts_count || 0);
        const previousBookingsAttention = (_prevCounts.pending_applications_count || 0) + (_prevCounts.conflicts_count || 0);
        const bookingsBtn = document.querySelector('.nav-item[data-page="bookings"] .nav-badge');
        if (bookingsAttention > previousBookingsAttention && bookingsBtn) {
            bookingsBtn.classList.remove('nav-badge-pulse');
            void bookingsBtn.offsetWidth;
            bookingsBtn.classList.add('nav-badge-pulse');
        }
        const notifBtn = document.querySelector('.nav-item[data-page="notifications"] .nav-badge');
        if (counts.unread_notifications > _prevCounts.unread_notifications && notifBtn) {
            notifBtn.classList.remove('nav-badge-pulse');
            void notifBtn.offsetWidth;
            notifBtn.classList.add('nav-badge-pulse');
        }
        _prevCounts = counts;
        _notificationCountsInitialized = true;
        updateNavBadge('clients', counts.new_clients);
        updateNavBadge('support', counts.unread_support);
        // Заявка не становится обработанной от простого открытия вкладки.
        // Бейдж снимается только после подтверждения/отклонения всех заявок.
        updateNavBadge('bookings', bookingsAttention);
        updateNavBadge('notifications', counts.unread_notifications);
        updateApplicationsAttention((counts.pending_applications_count || 0) > 0);
        const headerDot = document.getElementById('header-notification-dot');
        if (headerDot) {
            const hasUnread = Object.values(counts).some(Number);
            headerDot.classList.toggle('hidden', !hasUnread);
        }
        if (hasNewApplication && (!_applicationEventSource || _applicationEventSource.readyState !== EventSource.OPEN)) void playNewApplicationAlert();
        refreshWaitingAttention().catch(() => {});
        refreshConflictsAttention().catch(() => {});
    } catch(e) { /* silent */ }
}

function startBadgePolling() {
    pollNotificationCounts();
    if (_badgePollInterval) clearInterval(_badgePollInterval);
    // Скрытая вкладка браузера не тянет данные впустую.
    _badgePollInterval = setInterval(() => { if (!document.hidden) pollNotificationCounts(); }, 20000);
}

// --- Session Validation ---
let _sessionPollInterval = null;

async function validateSession() {
    if (isAdminOffline) return;
    try {
        const res = await fetch(`${API}/check-session`, { credentials: 'include', cache: 'no-store' });
        const data = res.ok ? await res.json().catch(() => null) : null;
        if (!res.ok || data?.ok !== true) {
            // Сессия невалидна (сменили пароль на другом устройстве) - разлогиниваем
            showLogin('Сессия завершена. Войдите снова.');
        }
    } catch { /* silent — не дергаем при ошибке сети */ }
}

function startSessionPolling() {
    validateSession();
    if (_sessionPollInterval) clearInterval(_sessionPollInterval);
    _sessionPollInterval = setInterval(() => { if (!document.hidden) validateSession(); }, 60000);
}

// --- Mobile Sidebar ---
function closeMobileSidebar() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    sidebar.classList.remove('open');
    document.body.classList.remove('sidebar-open');
}

// --- Toast ---
function showToast(msg, type = 'success') {
    const t = document.getElementById('toast');
    if (!t) return;
    const icon = type === 'success' ? '✓ ' : (type === 'error' ? '✕ ' : 'ℹ ');
    t.innerHTML = `<span style="font-weight:700;">${icon}</span> <span>${escapeHtml(msg)}</span>`;
    t.className = `toast ${type}`;
    t.classList.remove('hidden');
    clearTimeout(t._timeout);
    t._timeout = setTimeout(() => t.classList.add('hidden'), 3500);
}

// --- Auth ---
function hideInitialLoading() {
    document.getElementById('app-loading')?.remove();
}

async function restoreOfflineDashboard() {
    try {
        const snapshot = await offlineRead('api-cache', 'offline-snapshot');
        const requiredPaths = ['/bookings', '/instructors', '/instructor-daily-schedules',
            '/instructor-days-off', '/offline-mobile-bookings'];
        // Version 12 is accepted only as a one-time bridge for an already
        // saved snapshot. Every new online refresh writes the smaller v13
        // snapshot below.
        const usable = snapshot?.version >= 12
            && snapshot?.booking_window
            && snapshot?.slot_rules
            && requiredPaths.every(path => snapshot.data?.[path] !== undefined);
        if (!usable) return false;
        setOfflineState(true);
        showDashboard();
        return true;
    } catch (error) {
        console.warn('Локальный снимок админки недоступен', error);
        return false;
    }
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('login-error');
    errEl.classList.add('hidden');
    try {
        const res = await fetch(`${API}/login`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            credentials: 'include',
            body: JSON.stringify({
                username: document.getElementById('username').value,
                password: document.getElementById('password').value,
            }),
        });
        if (!res.ok) { errEl.textContent = 'Неверный логин или пароль'; errEl.classList.remove('hidden'); return; }
        showDashboard();
    } catch { errEl.textContent = 'Ошибка соединения'; errEl.classList.remove('hidden'); }
});

function showDashboard() {
    hideInitialLoading();
    document.getElementById('login-screen').classList.remove('active');
    document.getElementById('dashboard-screen').classList.add('active');
    updateApplicationSoundToggle();
    startApplicationEvents();
    startBadgePolling();
    startSessionPolling();
    startOfflineMonitoring();
    initPage();
}

function showLogin(message = '') {
    hideInitialLoading();
    stopApplicationEvents();
    resetApplicationAlertState();
    if (_badgePollInterval) clearInterval(_badgePollInterval);
    if (_sessionPollInterval) clearInterval(_sessionPollInterval);
    if (supportPollInterval) clearInterval(supportPollInterval);
    _badgePollInterval = null;
    _sessionPollInterval = null;
    supportPollInterval = null;
    if (offlineHeartbeatTimer) clearInterval(offlineHeartbeatTimer);
    offlineHeartbeatTimer = null;
    currentDialogUserId = null;
    closeMobileSidebar();

    const loginScreen = document.getElementById('login-screen');
    const dashboardScreen = document.getElementById('dashboard-screen');
    const errEl = document.getElementById('login-error');
    const passwordInput = document.getElementById('password');

    dashboardScreen?.classList.remove('active');
    loginScreen?.classList.add('active');
    if (passwordInput) passwordInput.value = '';
    if (errEl) {
        errEl.textContent = message;
        errEl.classList.toggle('hidden', !message);
    }
    if (window.location.hash) {
        history.replaceState(null, '', window.location.pathname + window.location.search);
    }
}

// --- Navigation ---
const pageTitles = {
    dashboard: 'Дашборд', bookings: 'Записи', instructors: 'Инструкторы', vehicles: 'Автопарк', clients: 'Клиенты',
    analytics: 'Аналитика', packages: 'Скидки', support: 'Поддержка',
    faq: 'FAQ', archive: 'Архив', notifications: 'События', audit: 'Журнал действий', settings: 'Настройки',
};

async function navigateTo(page) {
    // Old bookmarks used the former top-level waiting-list page. Keep them
    // useful, but show the list inside "Записи" where it belongs.
    if (page === 'waiting-list') {
        page = 'bookings';
        currentBookingTab = 'waiting-list';
    }
    if (page === 'conflicts') {
        page = 'bookings';
        currentBookingTab = 'conflicts';
    }
    document.querySelectorAll('.nav-item[data-page]').forEach(b => b.classList.remove('active'));
    const btn = document.querySelector(`.nav-item[data-page="${page}"]`);
    if (btn) btn.classList.add('active');
    document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
    document.getElementById(`page-${page}`).classList.add('active');
    document.getElementById('page-title').textContent = pageTitles[page] || page;
    // Сохраняем страницу в URL hash
    window.location.hash = page;
    // Close mobile sidebar
    closeMobileSidebar();
    // Останавливаем поллинг поддержки при выходе
    if (page !== 'support') {
        if (supportPollInterval) {
            clearInterval(supportPollInterval);
            supportPollInterval = null;
        }
        // При следующем входе в поддержку не открываем старый диалог
        // автоматически: именно открытие конкретного чата подтверждает чтение.
        currentDialogUserId = null;
    }
    if (page !== 'bookings') clearCompletedArchiveRefresh();
    if (page !== 'analytics') clearAnalyticsRevenueRefresh();
    // Вкладка поддержки не считается прочитанной при открытии: это происходит
    // только в API конкретного диалога. Для остальных вкладок фиксируем просмотр.
    const viewedCountKey = { bookings: 'unread_bookings', notifications: 'unread_notifications', clients: 'new_clients' };
    const viewedPath = { bookings: '/bookings/mark-viewed', notifications: '/notifications/mark-viewed', clients: '/clients/mark-viewed' };
    if (viewedPath[page]) {
        try {
            const viewed = await apiPost(viewedPath[page], {});
            // Офлайн-ответ не записал watermark на сервер. Не изображаем
            // успешное чтение: иначе следующий online polling вернёт бейдж.
            if (!viewed?.offline) {
                _badgeViewVersion += 1;
                _prevCounts[viewedCountKey[page]] = 0;
                updateNavBadge(page, 0);
            }
        } catch (e) {
            console.error('Не удалось отметить вкладку просмотренной', e);
        }
    }
    // Load data
    const loaders = { dashboard: loadDashboard, bookings: loadBookings, instructors: loadInstructors, vehicles: loadVehicles, clients: loadClients, analytics: loadAnalytics, packages: loadPackages, support: loadSupport, faq: () => { loadFaq(); loadPageFaq(); }, notifications: loadNotifications, audit: loadAudit, settings: loadSettings };
    if (loaders[page]) {
        Promise.resolve(loaders[page]()).catch((e) => {
            console.error(`Не удалось загрузить вкладку ${page}`, e);
            showToast(e.message || 'Не удалось загрузить данные вкладки', 'error');
        });
    }
    // Запускаем поллинг поддержки при входе
    if (page === 'support') {
        if (supportPollInterval) clearInterval(supportPollInterval);
        supportPollInterval = setInterval(() => {
            // Переписка обновляется только когда окно панели активно: список
            // диалогов весит около 86 КБ, и опрос впустую нагружает канал.
            if (document.hidden) return;
            if (currentDialogUserId) openDialog(currentDialogUserId);
            else loadSupport();
        }, 15000);
    }
}

document.querySelectorAll('.nav-item[data-page]').forEach(btn => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.page));
});

// Восстанавливаем страницу из URL hash после загрузки
window.addEventListener('hashchange', () => {
    const page = window.location.hash.substring(1);
    if (page && pageTitles[page]) {
        navigateTo(page);
    }
});

// Инициализация страницы при загрузке
function initPage() {
    const hash = window.location.hash.substring(1);
    if (hash && pageTitles[hash]) {
        navigateTo(hash);
    } else {
        navigateTo('dashboard');
    }
}

document.getElementById('logout-btn').addEventListener('click', async () => {
    try {
        await fetch(`${API}/logout`, {
            method: 'POST',
            credentials: 'include'
        });
    } catch { /* Даже при сетевой ошибке закрываем локальный UI. */ }
    showLogin('Вы вышли из панели. Войдите снова.');
});

document.getElementById('mobile-menu-btn').addEventListener('click', () => {
    const sidebar = document.getElementById('sidebar');
    const isOpen = sidebar.classList.toggle('open');
    document.body.classList.toggle('sidebar-open', isOpen);
});

// Закрытие sidebar по клику на overlay (body)
document.body.addEventListener('click', (e) => {
    const sidebar = document.getElementById('sidebar');
    const menuBtn = document.getElementById('mobile-menu-btn');
    
    if (sidebar.classList.contains('open') && 
        !sidebar.contains(e.target) && 
        !menuBtn.contains(e.target)) {
        sidebar.classList.remove('open');
        document.body.classList.remove('sidebar-open');
    }
});

// --- API helpers ---
async function readOfflineApi(path) {
    if (path.startsWith('/support/broadcast')) {
        throw new Error('Рассылка доступна только онлайн. Подключитесь к интернету.');
    }
    if (path === '/bookings/archive' || path.startsWith('/logs/archive/')) {
        throw new Error('Архив доступен только онлайн. Подключитесь к интернету.');
    }
    if (path === '/bookings' || path.startsWith('/bookings?')) {
        const offlineBookings = await offlineBookingList(path);
        if (offlineBookings) return offlineBookings;
    }
    const derived = await offlineDerivedRead(path);
    if (derived !== undefined) return derived;
    const cached = await offlineRead('api-cache', path);
    if (cached !== undefined) return cached;
    throw new Error('Нет локальных данных для этого раздела. Откройте админку онлайн, чтобы получить полный снимок.');
}

// --- Кэш ответов панели ---
// Одни и те же списки запрашивают несколько вкладок: полный список записей
// (около 730 КБ) тянут и дашборд, и аналитика, а при переключении вкладок всё
// повторяется. Держим недавние ответы в памяти и склеиваем одновременные
// запросы одного адреса — панель перестаёт качать те же данные заново.
const apiGetCache = new Map();
const apiGetInFlight = new Map();
const API_GET_DEFAULT_TTL_MS = 15000;
const API_GET_TTL_RULES = [
    [/^\/bookings(\?|$)/, 30000],
    [/^\/clients$/, 30000],
    [/^\/analytics\//, 30000],
    [/^\/dashboard$/, 15000],
    [/^\/instructors$/, 30000],
    [/^\/packages$/, 30000],
    [/^\/vehicles$/, 30000],
    [/^\/faq$/, 30000],
    [/^\/support\/dialogs$/, 5000],
    [/^\/support\/broadcast\/clients$/, 5000],
    [/^\/notification-counts$/, 0],
];

function apiGetTtl(path) {
    for (const [pattern, ttl] of API_GET_TTL_RULES) {
        if (pattern.test(path)) return ttl;
    }
    return API_GET_DEFAULT_TTL_MS;
}

// Любое изменение данных делает сохранённые ответы неактуальными.
function invalidateApiGetCache() {
    apiGetCache.clear();
}

// Кэш хранит собственную копию: вызывающий код всегда получает свежий объект,
// как и при обычном запросе к серверу.
function copyApiData(data) {
    if (typeof structuredClone === 'function') return structuredClone(data);
    return JSON.parse(JSON.stringify(data));
}

async function apiGet(path) {
    // A normal background snapshot is always parallel. Waiting happens only
    // after a real reconnect while queued offline operations are replayed.
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) return readOfflineApi(path);

    const ttl = apiGetTtl(path);
    const cached = apiGetCache.get(path);
    if (ttl > 0 && cached && Date.now() - cached.savedAt < ttl) return copyApiData(cached.data);

    // Одинаковые одновременные запросы выполняются один раз.
    const running = apiGetInFlight.get(path);
    if (running) return running;

    const request = (async () => {
        try {
            const res = await fetch(`${API}${path}`, {
                credentials: 'include',
                cache: path === '/notification-counts' ? 'no-store' : 'default',
            });
            if (res.status === 401) { showLogin('Сессия завершена. Войдите снова.'); throw new Error('Сессия завершена. Войдите снова.'); }
            if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.detail || 'Ошибка загрузки данных'); }
            const data = await res.json();
            if (ttl > 0) apiGetCache.set(path, { savedAt: Date.now(), data: copyApiData(data) });
            return data;
        } catch (error) {
            // Never mask a real server validation error with stale data.
            if (!(error instanceof TypeError)) throw error;
            setOfflineState(true);
            return readOfflineApi(path);
        } finally {
            apiGetInFlight.delete(path);
        }
    })();
    apiGetInFlight.set(path, request);
    return request;
}

// Every successful data mutation refreshes the currently visible screen.
// Individual actions may also refresh their own list immediately; this small
// debounce covers the remaining actions without issuing a reload per request
// when one form saves several related records (client + package + certificate).
let adminDataRefreshTimer = null;
function scheduleAdminDataRefresh(path) {
    // These POST requests only acknowledge a viewed badge; they do not change
    // business data and must not restart a page load during navigation.
    if (/\/(bookings|notifications|support|clients)\/mark-viewed$/.test(path)) return;
    clearTimeout(adminDataRefreshTimer);
    adminDataRefreshTimer = setTimeout(() => {
        const activePage = document.querySelector('.page.active')?.id?.replace(/^page-/, '');
        const loaders = {
            dashboard: loadDashboard, bookings: loadBookings, instructors: loadInstructors, vehicles: loadVehicles,
            clients: loadClients, analytics: loadAnalytics, packages: loadPackages,
            support: loadSupport, faq: loadFaq, notifications: loadNotifications, audit: loadAudit,
            settings: loadSettings,
        };
        loaders[activePage]?.().catch((error) => {
            console.error('Не удалось автоматически обновить данные', error);
        });
    }, 350);
}

function apiPost(path, data) {
    const signature = `POST:${path}:${JSON.stringify(data ?? null)}`;
    const existing = adminMutationInFlight.get(signature);
    if (existing) return existing;
    const operationId = createOperationId();
    const pending = apiPostOnce(path, data, operationId).finally(() => {
        if (adminMutationInFlight.get(signature) === pending) adminMutationInFlight.delete(signature);
    });
    adminMutationInFlight.set(signature, pending);
    return pending;
}

async function apiPostOnce(path, data, operationId) {
    // A create can reach the server successfully while its response is lost.
    // Keep one stable key for the online attempt and its queued retry.
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) {
        if (path.includes('/mark-viewed')) return { ok: true, offline: true };
        assertOfflineWriteAllowed(path);
        return queueOfflineOperation('POST', path, data, operationId);
    }
    try {
        const headers = {'Content-Type': 'application/json', 'X-Idempotency-Key': operationId};
        const res = await fetch(`${API}${path}`, { method: 'POST', headers, body: JSON.stringify(data), credentials: 'include' });
        if (res.status === 401) { showLogin('Сессия завершена. Войдите снова.'); throw new Error('Сессия завершена. Войдите снова.'); }
        if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.detail || 'Ошибка'); }
        const result = await res.json();
        invalidateApiGetCache();
        scheduleAdminDataRefresh(path);
        return result;
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        assertOfflineWriteAllowed(path);
        return queueOfflineOperation('POST', path, data, operationId);
    }
}
async function apiPut(path, data) {
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) {
        assertOfflineWriteAllowed(path);
        return queueOfflineOperation('PUT', path, data);
    }
    try {
        const res = await fetch(`${API}${path}`, { method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data), credentials: 'include' });
        if (res.status === 401) { showLogin('Сессия завершена. Войдите снова.'); throw new Error('Сессия завершена. Войдите снова.'); }
        if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.detail || 'Ошибка'); }
        const result = await res.json();
        invalidateApiGetCache();
        scheduleAdminDataRefresh(path);
        return result;
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        assertOfflineWriteAllowed(path);
        return queueOfflineOperation('PUT', path, data);
    }
}
async function apiDelete(path) {
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) {
        assertOfflineWriteAllowed(path);
        return queueOfflineOperation('DELETE', path, null);
    }
    try {
        const res = await fetch(`${API}${path}`, { method: 'DELETE', credentials: 'include' });
        if (res.status === 401) { showLogin('Сессия завершена. Войдите снова.'); throw new Error('Сессия завершена. Войдите снова.'); }
        if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.detail || 'Ошибка'); }
        const result = await res.json();
        invalidateApiGetCache();
        scheduleAdminDataRefresh(path);
        return result;
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        assertOfflineWriteAllowed(path);
        return queueOfflineOperation('DELETE', path, null);
    }
}

function assertOfflineWriteAllowed(path) {
    const bookingMutation = path === '/bookings/manual'
        || /^\/bookings\/-?\d+(?:\/(?:edit|status|confirm))?$/.test(path);
    if (!bookingMutation) {
        throw new Error('Это действие недоступно офлайн. Подключитесь к интернету.');
    }
}

// --- Dashboard ---
async function loadDashboard() {
    loadDashboardFinance();
    const [data, bookings] = await Promise.all([
        apiGet('/dashboard'),
        apiGet('/bookings').catch(() => null)
    ]);
    if (!data) return;

    // 1. Hero 4 Metrics Grid
    const sg = document.getElementById('stats-grid');
    if (sg) {
        sg.innerHTML = `
            <div class="stat-card revenue">
                <div class="stat-header">
                    <span class="stat-title">Выручка (Месяц)</span>
                    <div class="stat-icon">₸</div>
                </div>
                <div class="stat-value">${(data.revenue_month || 0).toLocaleString('ru-RU')} ₸</div>
                <div class="stat-trend up">↗ Выручка за текущий месяц</div>
            </div>
            <div class="stat-card primary">
                <div class="stat-header">
                    <span class="stat-title">Всего записей</span>
                    <div class="stat-icon">📅</div>
                </div>
                <div class="stat-value">${data.total_bookings || 0}</div>
                <div class="stat-trend up">Актуальная база занятий</div>
            </div>
            <div class="stat-card">
                <div class="stat-header">
                    <span class="stat-title">Клиентов в базе</span>
                    <div class="stat-icon">👤</div>
                </div>
                <div class="stat-value">${data.clients_count || 0}</div>
                <div class="stat-trend up">Зарегистрировано</div>
            </div>
            <div class="stat-card">
                <div class="stat-header">
                    <span class="stat-title">Инструкторов</span>
                    <div class="stat-icon">🚘</div>
                </div>
                <div class="stat-value">${data.instructors_count || 0}</div>
                <div class="stat-trend up">Штат специалистов</div>
            </div>
        `;
    }

    // 2. Secondary Mini Stats Bar
    const ssb = document.getElementById('secondary-stats-bar');
    if (ssb) {
        ssb.innerHTML = `
            <div class="mini-stat-card">
                <div class="mini-stat-label">Выручка сегодня</div>
                <div class="mini-stat-value" style="color:var(--success);">${(data.revenue_today || 0).toLocaleString('ru-RU')} ₸</div>
            </div>
            <div class="mini-stat-card">
                <div class="mini-stat-label">Выручка за неделю</div>
                <div class="mini-stat-value" style="color:var(--success);">${(data.revenue_week || 0).toLocaleString('ru-RU')} ₸</div>
            </div>
            <div class="mini-stat-card">
                <div class="mini-stat-label">Отменено</div>
                <div class="mini-stat-value" style="color:var(--danger);">${data.cancelled || 0}</div>
            </div>
            <div class="mini-stat-card">
                <div class="mini-stat-label">Не явились</div>
                <div class="mini-stat-value" style="color:var(--warning-text);">${data.no_shows || 0}</div>
            </div>
        `;
    }

    // 3. Today's Schedule Timeline Table
    const tbody = document.getElementById('dashboard-today-tbody');
    if (tbody) {
        const todayStr = new Date().toISOString().split('T')[0];
        const todayBookings = Array.isArray(bookings)
            ? bookings.filter(b => b.booking_date === todayStr || b.date === todayStr)
            : [];
        const count = document.getElementById('dashboard-today-count');
        if (count) {
            if (!Array.isArray(bookings)) {
                count.textContent = 'Не удалось загрузить количество';
            } else if (todayBookings.length) {
                count.textContent = 'Сегодня: ' + todayBookings.length;
            } else if (bookings.length) {
                count.textContent = 'Сегодня: 0 · Другие даты: ' + Math.min(bookings.length, 5);
            } else {
                count.textContent = 'Сегодня: 0';
            }
        }

        if (!Array.isArray(bookings)) {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px;">Не удалось загрузить расписание</td></tr>`;
        } else if (todayBookings.length > 0) {
            tbody.innerHTML = todayBookings.map(b => {
                const serviceLabel = b.service_type === 'exam' ? 'Экзамен' : 'Обучение';
                const transLabel = b.transmission === 'automatic' ? 'АКПП' : 'МКПП';
                return `
                    <tr>
                        <td><strong style="color:var(--primary);">${escapeHtml(b.start_time || b.time || '—')}</strong></td>
                        <td>
                            <div style="font-weight:600;color:var(--text-main);">${escapeHtml(b.client_name || b.client || '—')}${visitCountBadge(b.completed_visits)}</div>
                            <div style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(b.client_phone || '')}</div>
                        </td>
                        <td>${escapeHtml(b.instructor_name || b.instructor || '—')}</td>
                        <td>${escapeHtml(locationShort(b.location))}</td>
                        <td><span class="badge badge-primary">${serviceLabel} · ${transLabel}</span></td>
                        <td>${statusBadge(b.status)}</td>
                    </tr>
                `;
            }).join('');
        } else if (Array.isArray(bookings) && bookings.length > 0) {
            const upcoming = bookings.slice(0, 5);
            tbody.innerHTML = upcoming.map(b => {
                const serviceLabel = b.service_type === 'exam' ? 'Экзамен' : 'Обучение';
                const transLabel = b.transmission === 'automatic' ? 'АКПП' : 'МКПП';
                return `
                    <tr>
                        <td>
                            <strong style="color:var(--primary);">${escapeHtml(b.start_time || b.time || '—')}</strong>
                            <div style="font-size:11px;color:var(--text-muted);">${escapeHtml(b.booking_date || b.date || '')}</div>
                        </td>
                        <td>
                            <div style="font-weight:600;color:var(--text-main);">${escapeHtml(b.client_name || b.client || '—')}${visitCountBadge(b.completed_visits)}</div>
                            <div style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(b.client_phone || '')}</div>
                        </td>
                        <td>${escapeHtml(b.instructor_name || b.instructor || '—')}</td>
                        <td>${escapeHtml(locationShort(b.location))}</td>
                        <td><span class="badge badge-primary">${serviceLabel} · ${transLabel}</span></td>
                        <td>${statusBadge(b.status)}</td>
                    </tr>
                `;
            }).join('');
        } else {
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px;">На сегодня записей нет</td></tr>`;
        }
    }
}

// --- Bookings ---
const statusLabels = { pending:'Ожидает подтверждения', cancellation_pending:'Ожидает подтверждения отмены', reschedule_pending:'Ожидает подтверждения переноса', planned:'Запланирована', confirmed:'Подтверждена', in_progress:'Клиент пришёл', completed:'Завершена', cancelled:'Отменена', no_show:'Не явился', conflict:'Конфликт', disputed:'Спорная' };
const statusBadge = (s) => `<span class="badge badge-${s}">${statusLabels[s]||s}</span>`;

let currentBookingTab = 'active';
let currentBookingPage = 1;
const BOOKINGS_PAGE_SIZE = 15;
let completedArchiveRefreshTimer = null;
let openWaitingEntryId = null;
let waitingAttentionAcknowledged = false;
let conflictsAttentionAcknowledged = false;
let lastKnownConflictsCount = 0;

function updateApplicationsAttention(hasApplications) {
    const tab = document.getElementById('tab-applications');
    if (!tab) return;
    tab.classList.toggle('applications-tab-attention', Boolean(hasApplications));
    tab.title = hasApplications ? 'Есть необработанные заявки' : '';
}

function switchBookingTab(tab) {
    currentBookingTab = tab;
    currentBookingPage = 1;
    if (tab !== 'completed') clearCompletedArchiveRefresh();
    document.querySelectorAll('.booking-tab').forEach(t => {
        t.classList.remove('active');
        t.style.borderBottomColor = '';
        t.style.color = '';
    });
    const active = document.getElementById(`tab-${tab}`);
    if (active) {
        active.classList.add('active');
    }
    const isWaiting = tab === 'waiting-list';
    const isConflicts = tab === 'conflicts';
    document.getElementById('waiting-list-section')?.classList.toggle('hidden', !isWaiting);
    document.getElementById('conflicts-section')?.classList.toggle('hidden', !isConflicts);
    document.getElementById('bookings-list-section')?.classList.toggle('hidden', isWaiting || isConflicts);
    document.getElementById('booking-filter-controls')?.classList.toggle('hidden', isWaiting || isConflicts);
    document.getElementById('purge-cancelled-bookings-button')?.classList.toggle('hidden', tab !== 'cancelled');
    if (isWaiting) {
        waitingAttentionAcknowledged = true;
        updateWaitingAttention(false);
        loadWaitingList();
        return;
    }
    if (isConflicts) {
        conflictsAttentionAcknowledged = true;
        updateConflictsAttention(false);
        loadConflicts();
        return;
    }
    loadBookings();
}

async function loadBookings() {
    if (currentBookingTab === 'waiting-list') {
        document.getElementById('waiting-list-section')?.classList.remove('hidden');
        document.getElementById('bookings-list-section')?.classList.add('hidden');
        document.getElementById('booking-filter-controls')?.classList.add('hidden');
        return loadWaitingList();
    }
    if (currentBookingTab === 'conflicts') {
        document.getElementById('conflicts-section')?.classList.remove('hidden');
        document.getElementById('bookings-list-section')?.classList.add('hidden');
        document.getElementById('booking-filter-controls')?.classList.add('hidden');
        return loadConflicts();
    }
    document.getElementById('waiting-list-section')?.classList.add('hidden');
    document.getElementById('conflicts-section')?.classList.add('hidden');
    document.getElementById('bookings-list-section')?.classList.remove('hidden');
    document.getElementById('booking-filter-controls')?.classList.remove('hidden');
    const params = new URLSearchParams();
    const df = document.getElementById('filter-date-from').value;
    const dt = document.getElementById('filter-date-to').value;
    const loc = document.getElementById('filter-location').value;
    if (df) params.set('date_from', df);
    if (dt) params.set('date_to', dt);
    if (loc) params.set('location', loc);

    if (currentBookingTab === 'active') {
        params.set('status', 'planned,confirmed,in_progress');
    } else if (currentBookingTab === 'applications') {
        params.set('status', 'pending,cancellation_pending,reschedule_pending');
    } else if (currentBookingTab === 'completed') {
        params.set('status', 'completed,no_show');
    } else if (currentBookingTab === 'cancelled') {
        params.set('status', 'cancelled');
    }

    params.set('page', currentBookingPage);
    params.set('page_size', BOOKINGS_PAGE_SIZE);
    const response = await apiGet(`/bookings?${params}`);
    if (!response) return;
    const offlineItems = Array.isArray(response) ? response : null;
    const totalOfflinePages = offlineItems ? Math.max(1, Math.ceil(offlineItems.length / BOOKINGS_PAGE_SIZE)) : 0;
    if (offlineItems) currentBookingPage = Math.min(currentBookingPage, totalOfflinePages);
    const data = offlineItems
        ? offlineItems.slice((currentBookingPage - 1) * BOOKINGS_PAGE_SIZE, currentBookingPage * BOOKINGS_PAGE_SIZE)
        : (response.items || []);
    const pagination = offlineItems
        ? { page: currentBookingPage, page_size: BOOKINGS_PAGE_SIZE, total: offlineItems.length, total_pages: totalOfflinePages }
        : response.pagination;
    scheduleCompletedArchiveRefresh(data);
    if (currentBookingTab === 'cancelled') refreshWaitingAttention();
    
    const tbody = document.querySelector('#bookings-table tbody');
    const mobileCards = document.getElementById('bookings-mobile-cards');
    
    // Rejected applications remain in the database for audit and client
    // notifications, but must not appear in the administrator's lists.
    const visibleBookings = currentBookingTab === 'cancelled'
        ? data.filter(booking => booking.admin_confirmed !== false)
        : data;

    if (!visibleBookings.length) {
        renderBookingsPagination(pagination);
        tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;color:var(--text-secondary);padding:32px">\u041d\u0435\u0442 \u0437\u0430\u043f\u0438\u0441\u0435\u0439</td></tr>';
        if (mobileCards) mobileCards.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:32px">\u041d\u0435\u0442 \u0437\u0430\u043f\u0438\u0441\u0435\u0439</p>';
        return; 
    }
    
    const isEditable = currentBookingTab === 'active';
    
    tbody.innerHTML = visibleBookings.map(b => {
        const sourceBadge = b.source === 'mobile'
            ? '<span class="badge badge-primary" style="margin-left:6px" title="\u0421\u043e\u0437\u0434\u0430\u043d\u043e \u0432 \u043c\u043e\u0431\u0438\u043b\u044c\u043d\u043e\u043c \u043f\u0440\u0438\u043b\u043e\u0436\u0435\u043d\u0438\u0438">\ud83d\udcf1</span>'
            : b.source === 'telegram'
            ? '<span class="badge badge-info" style="margin-left:6px" title="Telegram-бот">\u2708\ufe0f</span>'
            : '';
        const numberLine = b.booking_number ? `<br><small style="color:var(--primary);font-weight:bold">#${b.booking_number}</small>` : '';
        const actionId = `'${String(b.id)}'`;
        const isLocalOffline = String(b.id).startsWith('offline-');
        const isPendingConfirm = b.status === 'pending' || b.status === 'conflict' || b.status === 'disputed';
        const isPending = pendingDeletes[b.id] ? 'pending-delete' : '';
        const btnText = pendingDeletes[b.id] ? '\u2713 \u041f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044c' : '\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c';
        const telegramWriteButton = b.source === 'telegram' && b.client_id
            ? `<button class="btn btn-primary btn-sm" onclick="openClientChat(${b.client_id})" style="font-size:0.72rem">💬 Написать</button>` : '';
        let actions = '';
        if (isLocalOffline) {
            const reason = b.conflict_reason ? `<br><small style="color:#b45309">${escapeHtml(b.conflict_reason)}</small>` : '<br><small style="color:var(--text-secondary)">Офлайн-запись ожидает синхронизации</small>';
            actions = `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><button class="btn btn-outline-danger btn-sm" onclick="deleteBooking(${actionId})" style="font-size:0.72rem">Отменить</button>${reason}</div>`;
        } else if (b.status === 'cancellation_pending') {
            actions = `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><button class="btn btn-success btn-sm" onclick="confirmCancellation(${b.id})">✅ Подтвердить отмену</button><button class="btn btn-outline btn-sm" onclick="rejectCancellation(${b.id})">↩️ Отклонить</button></div>`;
        } else if (b.status === 'reschedule_pending') {
            const requested = `${b.requested_reschedule_date || '—'} ${b.requested_reschedule_start_time || ''}`.trim();
            actions = `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><small style="color:var(--primary)">Перенос на: ${escapeHtml(requested)}</small><button class="btn btn-success btn-sm" onclick="resolveRescheduleRequest(${b.id}, 'confirm')">✅ Подтвердить перенос</button><button class="btn btn-outline-danger btn-sm" onclick="resolveRescheduleRequest(${b.id}, 'reject')">↩️ Отклонить</button></div>`;
        } else if (isPendingConfirm) {
            const conflictInfo = b.conflict_reason ? `<br><small style="color:red">${escapeHtml(b.conflict_reason)}</small>` : '';
            actions = `
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
                <button class="btn btn-success btn-sm" onclick="confirmBooking(${b.id})" style="font-size:0.72rem">\u2705 Подтвердить</button>
                <button class="btn btn-outline-danger btn-sm" onclick="rejectBooking(${b.id})" style="font-size:0.72rem">\u274c Отклонить</button>
                <button class="btn btn-outline btn-sm" onclick="copyBookingCard(${b.id})" style="font-size:0.72rem" title="Карточка записи">\ud83d\udccb</button>
                <button class="btn btn-outline btn-sm" onclick="copyBookingReminder(${b.id})" style="font-size:0.72rem" title="Скопировать напоминание">🔔</button>
                ${conflictInfo}
            </div>`;
        } else if (isEditable) {
            actions = `
            <div style="display:flex;align-items:center;gap:5px">
                <button class="btn btn-outline btn-icon btn-sm" onclick="editBooking(${b.id})" title="\u0420\u0435\u0434\u0430\u043a\u0442\u0438\u0440\u043e\u0432\u0430\u0442\u044c">\u270f\ufe0f</button>
                <button class="btn btn-outline btn-sm" onclick="copyBookingCard(${b.id})" style="font-size:0.72rem" title="Карточка записи">\ud83d\udccb</button>
                <button class="btn btn-outline btn-sm" onclick="copyBookingReminder(${b.id})" style="font-size:0.72rem" title="Скопировать напоминание">🔔</button>
                ${telegramWriteButton}
                <button class="btn btn-outline-danger btn-sm" onclick="deleteBooking(${b.id})" style="font-size:0.72rem">${btnText}</button>
            </div>`;
        } else if (currentBookingTab === 'cancelled') {
            actions = `<div style="display:flex;gap:5px"><button class="btn btn-outline btn-sm" onclick="copySlotText(${b.id})" title="Скопировать предложение для листа ожидания">📋 Предложить слот</button><button class="btn btn-outline-danger btn-sm" onclick="purgeCancelledBooking(${b.id})">🗑️ Удалить</button></div>`;
        }
        const rowStyle = isPendingConfirm ? 'style="background:#fff3cd"' : '';
        return `<tr class="${isPending} booking-reminder-row" data-booking-start="${b.date}T${b.start_time.slice(0,5)}:00" ${rowStyle}>
        <td>${b.date}${numberLine}</td>
        <td class="booking-time-cell"><strong>${b.start_time.slice(0,5)}</strong><small class="booking-countdown" style="color:var(--text-secondary)"></small></td>
        <td><strong>${escapeHtml(b.client_name)}</strong>${visitCountBadge(b.completed_visits)}${sourceBadge}<br><small style="color:var(--text-secondary)">${escapeHtml(b.client_phone||'')}</small></td>
        <td>${b.instructor_name}</td>
        <td>${b.transmission === 'manual' ? 'МКПП' : b.transmission === 'automatic' ? 'АКПП' : escapeHtml(b.transmission || '—')}</td>
        <td>${b.service_type==='training'?'\u041e\u0431\u0443\u0447\u0435\u043d\u0438\u0435':'\u042d\u043a\u0437\u0430\u043c\u0435\u043d'}</td>
        <td><small>${escapeHtml(locationShort(b.location))}</small></td>
        <td>${statusBadge(b.status)}</td>
        <td>${paymentSummary(b)}</td>
        <td>${actions}</td>
    </tr>`;
    }).join('');
    updateBookingCountdowns();
    
    if (mobileCards) {
        mobileCards.innerHTML = visibleBookings.map(b => {
            const sourceBadge = b.source === 'mobile' ? '\ud83d\udcf1 ' : '';
            const numberLine = b.booking_number
                ? `<br><small style="color:var(--primary);font-weight:bold">#${b.booking_number}</small>`
                : '';
            const actionId = `'${String(b.id)}'`;
            const isLocalOffline = String(b.id).startsWith('offline-');
            const isPendingConfirm = b.status === 'pending' || b.status === 'conflict' || b.status === 'disputed';
            const isPending = pendingDeletes[b.id] ? 'pending-delete' : '';
            const btnText = pendingDeletes[b.id] ? '\u041f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044c' : '\u041e\u0442\u043c\u0435\u043d\u0438\u0442\u044c';
            const telegramWriteButton = b.source === 'telegram' && b.client_id
                ? `<button class="btn btn-primary btn-sm" onclick="openClientChat(${b.client_id})" style="flex:1">💬 Написать</button>` : '';
            
            let actions = '';
            if (isLocalOffline) {
                const reason = b.conflict_reason ? `<div style="color:#b45309;font-size:11px;margin-top:5px">${escapeHtml(b.conflict_reason)}</div>` : '';
                actions = `<button class="btn btn-outline-danger btn-sm" onclick="deleteBooking(${actionId})" style="flex:1">Отменить</button>${reason}`;
            } else if (b.status === 'cancellation_pending') {
                actions = `<button class="btn btn-success btn-sm" onclick="confirmCancellation(${b.id})" style="flex:1">✅ Подтвердить отмену</button><button class="btn btn-outline btn-sm" onclick="rejectCancellation(${b.id})" style="flex:1">↩️ Отклонить</button>`;
            } else if (b.status === 'reschedule_pending') {
                const requested = `${b.requested_reschedule_date || '—'} ${b.requested_reschedule_start_time || ''}`.trim();
                actions = `<div style="font-size:11px;color:var(--primary);margin-bottom:6px">Перенос на: ${escapeHtml(requested)}</div><button class="btn btn-success btn-sm" onclick="resolveRescheduleRequest(${b.id}, 'confirm')" style="flex:1">✅ Подтвердить</button><button class="btn btn-outline-danger btn-sm" onclick="resolveRescheduleRequest(${b.id}, 'reject')" style="flex:1">↩️ Отклонить</button>`;
            } else if (isPendingConfirm) {
                const conflictInfo = b.conflict_reason ? `<div style="color:red;font-size:11px;margin-top:5px">${escapeHtml(b.conflict_reason)}</div>` : '';
                actions = `
                    <button class="btn btn-success btn-sm" onclick="confirmBooking(${b.id})" style="flex:1">\u2705 \u041f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u044c</button>
                    <button class="btn btn-outline-danger btn-sm" onclick="rejectBooking(${b.id})" style="flex:1">\u274c \u041e\u0442\u043a\u043b\u043e\u043d\u0438\u0442\u044c</button>
                    <button class="btn btn-outline btn-sm" onclick="copyBookingCard(${b.id})" style="flex:1" title="\u041a\u0430\u0440\u0442\u043e\u0447\u043a\u0430 \u0437\u0430\u043f\u0438\u0441\u0438">\ud83d\udccb</button>
                    <button class="btn btn-outline btn-sm" onclick="copyBookingReminder(${b.id})" style="flex:1" title="Скопировать напоминание">🔔</button>
                    ${conflictInfo}
                `;
            } else if (isEditable) {
                actions = `
                    <button class="btn btn-outline btn-sm" onclick="editBooking(${b.id})" style="flex:1">\u270f\ufe0f \u0418\u0437\u043c\u0435\u043d\u0438\u0442\u044c</button>
                    <button class="btn btn-outline btn-sm" onclick="copyBookingReminder(${b.id})" style="flex:1" title="Скопировать напоминание">🔔</button>
                    ${telegramWriteButton}
                    <button class="btn btn-outline-danger btn-sm" onclick="deleteBooking(${b.id})" style="flex:1">${btnText}</button>
                `;
            } else if (currentBookingTab === 'cancelled') {
                actions = `<button class="btn btn-outline btn-sm" onclick="copySlotText(${b.id})" style="flex:1">📋 Предложить слот</button><button class="btn btn-outline-danger btn-sm" onclick="purgeCancelledBooking(${b.id})" style="flex:1">🗑️ Удалить</button>`;
            }
            
            const cardStyle = isPendingConfirm ? 'style="background:#fff3cd"' : '';
            return `
                <div class="mobile-card ${isPending}" ${cardStyle}>
                    <div class="mobile-card-header">
                        <div>
                            <div class="mobile-card-title">${sourceBadge}${escapeHtml(b.client_name)}${visitCountBadge(b.completed_visits)}${numberLine}</div>
                            <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">${b.client_phone || ''}</div>
                        </div>
                        ${statusBadge(b.status)}
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">\u0414\u0430\u0442\u0430:</span>
                        <span class="mobile-card-value"><strong>${b.date}</strong></span>
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">\u0412\u0440\u0435\u043c\u044f:</span>
                        <span class="mobile-card-value">${b.start_time.slice(0,5)}</span>
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">\u0418\u043d\u0441\u0442\u0440\u0443\u043a\u0442\u043e\u0440:</span>
                        <span class="mobile-card-value">${b.instructor_name}</span>
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">КПП:</span>
                        <span class="mobile-card-value">${b.transmission === 'manual' ? 'МКПП' : b.transmission === 'automatic' ? 'АКПП' : escapeHtml(b.transmission || '—')}</span>
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">\u0423\u0441\u043b\u0443\u0433\u0430:</span>
                        <span class="mobile-card-value">${b.service_type==='training'?'\u041e\u0431\u0443\u0447\u0435\u043d\u0438\u0435':'\u042d\u043a\u0437\u0430\u043c\u0435\u043d'}</span>
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">\u041f\u043b\u043e\u0449\u0430\u0434\u043a\u0430:</span>
                        <span class="mobile-card-value">${escapeHtml(locationShort(b.location))}</span>
                    </div>
                    <div class="mobile-card-row">
                        <span class="mobile-card-label">\u0426\u0435\u043d\u0430:</span>
                        <span class="mobile-card-value">${paymentSummary(b)}</span>
                    </div>
                    ${actions ? `<div style="display:flex;gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid var(--border-color)">${actions}</div>` : ''}
                </div>
            `;
        }).join('');
    }
    renderBookingsPagination(pagination);
}

function clearCompletedArchiveRefresh() {
    if (completedArchiveRefreshTimer) {
        clearTimeout(completedArchiveRefreshTimer);
        completedArchiveRefreshTimer = null;
    }
}

function scheduleCompletedArchiveRefresh(bookings) {
    clearCompletedArchiveRefresh();
    if (currentBookingTab !== 'completed' || !Array.isArray(bookings)) return;
    // Возраст архива считается по дате занятия. После полуночи в Казахстане
    // перечитываем вкладку, чтобы записи каждого нового дня исчезали вовремя.
    const kzClock = currentKzClock();
    const minutesUntilMidnight = 24 * 60 - kzClock.minutes;
    completedArchiveRefreshTimer = setTimeout(() => {
        completedArchiveRefreshTimer = null;
        const activePage = document.querySelector('.page.active')?.id;
        if (activePage === 'page-bookings' && currentBookingTab === 'completed') {
            loadBookings().catch(error => console.error('Не удалось обновить завершённые записи после архивирования', error));
        }
    }, minutesUntilMidnight * 60 * 1000 + 1000);
}

function renderBookingsPagination(pagination) {
    const container = document.getElementById('bookings-pagination');
    if (!container) return;
    if (!pagination || pagination.total_pages <= 1) {
        container.innerHTML = '';
        return;
    }
    const { page, total_pages: totalPages, total } = pagination;
    const pages = new Set([1, totalPages, page - 1, page, page + 1]);
    const buttons = [...pages]
        .filter(number => number >= 1 && number <= totalPages)
        .sort((a, b) => a - b)
        .map(number => `<button class="btn btn-sm ${number === page ? 'btn-primary' : 'btn-outline'}" onclick="changeBookingPage(${number})" ${number === page ? 'aria-current="page"' : ''}>${number}</button>`)
        .join('');
    container.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap;padding:16px 0 4px">
            <button class="btn btn-outline btn-sm" onclick="changeBookingPage(1)" ${page === 1 ? 'disabled' : ''} title="Первая страница">«</button>
            <button class="btn btn-outline btn-sm" onclick="changeBookingPage(${page - 1})" ${page === 1 ? 'disabled' : ''} title="Предыдущая страница">‹</button>
            ${buttons}
            <button class="btn btn-outline btn-sm" onclick="changeBookingPage(${page + 1})" ${page === totalPages ? 'disabled' : ''} title="Следующая страница">›</button>
            <button class="btn btn-outline btn-sm" onclick="changeBookingPage(${totalPages})" ${page === totalPages ? 'disabled' : ''} title="Последняя страница">»</button>
            <span style="font-size:12px;color:var(--text-secondary);margin-left:4px">Всего: ${total}</span>
        </div>`;
}

function changeBookingPage(page) {
    currentBookingPage = Math.max(1, page);
    loadBookings();
}

function applyBookingFilters() {
    currentBookingPage = 1;
    loadBookings();
}

function paymentSummary(booking) {
    if (booking.package_id) {
        return '<span class="payment-method payment-method--package" title="Оплачено пакетом, деньги не брать">📦 Пакет</span>';
    }
    if (booking.certificate_id || booking.certificate_amount > 0) {
        return '<span class="payment-method payment-method--certificate" title="Оплачено сертификатом, деньги не брать">🎟️ Сертификат</span>';
    }
    if (booking.referral_discount_amount > 0) {
        return `<strong>🎁 Скидка: ${booking.referral_discount_amount.toLocaleString()} ₸</strong><br><strong>К оплате: ${booking.price.toLocaleString()} ₸</strong>${booking.payment_status === 'paid' ? '<br><small style="color:var(--success)">✅ Оплата получена</small>' : ''}`;
    }
    return `<strong>${booking.price.toLocaleString()} ₸</strong>${booking.payment_status === 'paid' ? '<br><small style="color:var(--success)">✅ Оплата получена</small>' : ''}`;
}

async function editBooking(bookingId) {
    try {
        const bookings = await apiGet('/bookings');
        const booking = bookings.find(b => b.id === bookingId);
        if (!booking) {
            showToast('Запись не найдена', 'error');
            return;
        }

        const instructors = await apiGet('/instructors');

        document.getElementById('modal-title').textContent = 'Изменить запись';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group">
                <label>Дата</label>
                <input type="date" id="edit-booking-date" value="${booking.date}">
            </div>
            <div class="form-group">
                <label>Время начала</label>
                <input type="time" id="edit-booking-time" value="${booking.start_time.slice(0,5)}">
            </div>
            <div class="form-group">
                <label>Инструктор</label>
                <select id="edit-booking-instructor">
                    ${instructors.map(i => `<option value="${i.id}" ${i.name === booking.instructor_name ? 'selected' : ''}>${escapeHtml(i.name)}</option>`).join('')}
                </select>
            </div>
            <div class="form-group">
                <label>КПП</label>
                <select id="edit-booking-transmission">
                    <option value="manual" ${booking.transmission === 'manual' ? 'selected' : ''}>Механика</option>
                    <option value="automatic" ${booking.transmission === 'automatic' ? 'selected' : ''}>Автомат</option>
                </select>
            </div>
            <div class="form-group">
                <label>Площадка</label>
                <select id="edit-booking-location">
                    <option value="${LOCATION_FULL}" ${locationFull(booking.location) === LOCATION_FULL ? 'selected' : ''}>${LOCATION_SHORT}</option>
                </select>
            </div>
            ${booking.certificate_id ? `
                <div class="form-group">
                    <label>Сертификат</label>
                    <div style="padding:8px 12px;background:var(--success-bg);color:var(--success);border-radius:6px;font-size:13px">
                        ✓ Сертификат применен (${booking.certificate_amount}₸)
                    </div>
                </div>
            ` : `
                <div class="form-group">
                    <label>Код сертификата</label>
                    <div style="display:flex;gap:8px;align-items:stretch">
                        <input type="text" id="edit-booking-certificate" placeholder="Введите код сертификата" style="flex:1">
                        <button class="btn btn-primary" onclick="applyCertificate(${bookingId})" style="white-space:nowrap;padding:0 16px">Применить</button>
                    </div>
                    <small style="color:var(--text-secondary);font-size:12px;margin-top:4px;display:block">Сертификат должен точно совпадать с ценой услуги (${booking.price}₸)</small>
                </div>
            `}
            <p style="color:var(--text-secondary);font-size:13px">⚠️ Изменения проверяются на доступность инструктора.</p>
        `;
        document.getElementById('modal-save-btn').style.display = 'block';
        document.getElementById('modal-save-btn').onclick = async () => {
            const newDate = document.getElementById('edit-booking-date').value;
            const newTime = document.getElementById('edit-booking-time').value;
            const newInstructorId = parseInt(document.getElementById('edit-booking-instructor').value);
            const newTransmission = document.getElementById('edit-booking-transmission').value;
            const newLocation = document.getElementById('edit-booking-location').value;

            if (!newDate || !newTime) {
                showToast('Заполните дату и время', 'error');
                return;
            }

            try {
                await apiPut(`/bookings/${bookingId}/edit`, {
                    new_date: newDate,
                    new_start_time: newTime,
                    new_instructor_id: newInstructorId,
                    new_transmission: newTransmission,
                    new_location: newLocation,
                });
                showToast('Запись обновлена');
                closeModal();
                loadBookings();
            } catch (e) {
                showToast(e.message, 'error');
            }
        };
        document.getElementById('app-modal').classList.remove('hidden');
    } catch (e) {
        showToast(e.message, 'error');
    }
}

async function applyCertificate(bookingId) {
    const certificateCode = document.getElementById('edit-booking-certificate').value.trim();
    
    if (!certificateCode) {
        showToast('Введите код сертификата', 'error');
        return;
    }
    
    if (!confirm(`Применить сертификат ${certificateCode} к этой записи?\n\nСумма сертификата должна точно совпадать с ценой услуги.`)) {
        return;
    }
    
    try {
        const result = await apiPost(`/bookings/${bookingId}/apply-certificate`, {
            certificate_code: certificateCode
        });

        if (result && result.ok) {
            showToast(`Сертификат применен! Оплачено: ${result.amount}₸`);
            closeModal();
            loadBookings();
        } else {
            showToast('Ошибка при применении сертификата', 'error');
        }
    } catch (e) {
        showToast(e.message || 'Ошибка при применении сертификата', 'error');
    }
}

const pendingDeletes = {};

async function deleteBooking(id) {
    if (pendingDeletes[id]) {
        clearTimeout(pendingDeletes[id]);
        delete pendingDeletes[id];

        try {
            if (String(id).startsWith('offline-')) {
                await cancelUnsyncedOfflineBooking(String(id).slice('offline-'.length));
                showToast('Офлайн-запись отменена');
                loadBookings();
                return;
            }
            await apiPut(`/bookings/${id}/status`, { status: 'cancelled' });
            showToast('Запись отменена');
            loadBookings();
        } catch (e) {
            showToast(e.message, 'error');
        }
    } else {
        if (!confirm('Отменить эту запись? Нажмите OK, затем нажмите "Отменить" ещё раз для подтверждения.')) return;

        const timeoutId = setTimeout(() => {
            delete pendingDeletes[id];
            showToast('Время на подтверждение истекло', 'error');
            loadBookings();
        }, 10000);
        
        pendingDeletes[id] = timeoutId;
        showToast('Нажмите "Отменить" ещё раз в течение 10 секунд', 'error');
        loadBookings();
    }
}

async function confirmCancellation(id) {
    if (!confirm('Подтвердить отмену записи? Клиент и инструктор получат уведомление.')) return;
    try { await apiPut(`/bookings/${id}/status`, { status: 'cancelled' }); showToast('Отмена подтверждена'); loadBookings(); }
    catch (e) { showToast(e.message || 'Не удалось подтвердить отмену', 'error'); }
}

async function rejectCancellation(id) {
    if (!confirm('Отклонить заявку на отмену и сохранить запись?')) return;
    try { await apiPut(`/bookings/${id}/status`, { status: 'confirmed' }); showToast('Заявка на отмену отклонена'); loadBookings(); }
    catch (e) { showToast(e.message || 'Не удалось отклонить отмену', 'error'); }
}

async function resolveRescheduleRequest(id, action) {
    const label = action === 'confirm' ? 'подтвердить перенос' : 'отклонить заявку на перенос';
    if (!confirm(`Вы уверены, что хотите ${label}?`)) return;
    try {
        await apiPost(`/bookings/${id}/reschedule-request/resolve`, { action });
        showToast(action === 'confirm' ? 'Перенос подтверждён' : 'Заявка на перенос отклонена');
        loadBookings();
    } catch (e) {
        showToast(e.message || 'Не удалось рассмотреть заявку на перенос', 'error');
    }
}

const remindedBookingMinutes = new Set();
function updateBookingCountdowns() {
    const now = new Date();
    document.querySelectorAll('.booking-reminder-row[data-booking-start]').forEach(row => {
        const start = new Date(row.dataset.bookingStart);
        const minutes = Math.ceil((start - now) / 60000);
        const target = row.querySelector('.booking-countdown');
        if (target) target.textContent = minutes > 0 ? `через ${minutes} мин.` : 'началось / прошло';
        // Five short, deliberate attention windows: 65, 64, 63, 62 and 61
        // minutes before the lesson.  Each window blinks ten times then stops.
        const reminderKey = `${row.dataset.bookingStart}:${minutes}`;
        if (minutes >= 61 && minutes <= 65 && !remindedBookingMinutes.has(reminderKey)) {
            remindedBookingMinutes.add(reminderKey);
            let count = 0;
            const blink = setInterval(() => {
                row.classList.toggle('booking-reminder-flash');
                if (++count >= 20) { clearInterval(blink); row.classList.remove('booking-reminder-flash'); }
            }, 250);
        }
    });
}
setInterval(updateBookingCountdowns, 10000);

async function purgeCancelledBooking(id) {
    if (!confirm('Удалить отменённую запись из списка без возможности восстановления?')) return;
    try {
        await apiDelete(`/bookings/${id}`);
        showToast('Отменённая запись удалена из списка');
        loadBookings();
    } catch (e) { showToast(e.message || 'Не удалось удалить запись', 'error'); }
}

async function purgeAllCancelledBookings() {
    if (currentBookingTab !== 'cancelled') return;
    if (isAdminOffline) {
        showToast('Массовое удаление отменённых записей доступно только при подключении к серверу.', 'error');
        return;
    }
    if (!confirm('Удалить все отменённые записи без возможности восстановления? Будут затронуты только записи из этой вкладки.')) return;
    try {
        const result = await apiDelete('/bookings/cancelled');
        currentBookingPage = 1;
        showToast(result.deleted ? `Удалено отменённых записей: ${result.deleted}` : 'Во вкладке нет записей для удаления');
        await loadBookings();
    } catch (e) { showToast(e.message || 'Не удалось удалить отменённые записи', 'error'); }
}

async function openClientChat(clientId) {
    if (!clientId) {
        showToast('У этого клиента нет Telegram-профиля: свяжитесь с ним по телефону', 'error');
        return;
    }
    if (broadcastMode) {
        const toggle = document.getElementById('broadcast-mode-toggle');
        if (toggle) toggle.checked = false;
        toggleBroadcastMode(false);
    }
    currentSupportChannel = 'clients';
    await navigateTo('support');
    await openDialog(clientId);
}

async function cancelUnsyncedOfflineBooking(operationId) {
    const operation = await offlineRead('operations', operationId);
    await removeOfflineOperation(operationId);
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot) return;
    const localBooking = (snapshot.bookings || []).find(b => String(b.id) === `offline-${operationId}`);
    snapshot.bookings = (snapshot.bookings || []).filter(b => String(b.id) !== `offline-${operationId}`);
    const client = snapshot.clients?.find(item => String(item.id) === String(localBooking?.client_id));
    if (client) client.bookings_count = Math.max(0, Number(client.bookings_count || 0) - 1);
    if (client && Number(client.id) < 0 && client.bookings_count === 0 && operation?.local_client_id === client.id) {
        snapshot.clients = snapshot.clients.filter(item => item.id !== client.id);
    }
    await offlineStore('api-cache', 'offline-snapshot', snapshot);
    await offlineStore('api-cache', '/bookings', snapshot.bookings);
    await offlineStore('api-cache', '/clients', snapshot.clients);
    renderOfflineIssues(await offlineOperations());
}

async function exportBookings() {
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) { showToast('Экспорт доступен после восстановления интернета', 'error'); return; }
    const params = new URLSearchParams();
    const df = document.getElementById('filter-date-from')?.value;
    const dt = document.getElementById('filter-date-to')?.value;
    if (df) params.set('date_from', df);
    if (dt) params.set('date_to', dt);
    window.open(`${API}/export/bookings?${params}`, '_blank');
}

async function downloadCompletedDailyReport() {
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) { showToast('Отчёт доступен после восстановления интернета', 'error'); return; }
    const response = await fetch(API + '/reports/completed-daily', { credentials: 'include' });
    if (!response.ok) { showToast('Не удалось сформировать отчёт', 'error'); return; }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = 'greentime-completed-report.html';
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
}

async function exportClients() {
    if (offlineReplayInProgress) await waitForOfflineReplay();
    if (isAdminOffline) { showToast('Экспорт доступен после восстановления интернета', 'error'); return; }
    window.open(`${API}/export/clients`, '_blank');
}

function exportFullBackup() { 
    if (!confirm('Создать полную резервную копию базы данных?\n\nБудут выгружены все данные: клиенты, записи, инструкторы, автопарк, сертификаты, уведомления и т.д.')) return;
    showToast('Создание резервной копии... Это может занять несколько секунд', 'success');
    window.open(`${API}/export/full-backup`, '_blank'); 
}

function showRestoreBackupDialog() {
    if (!confirm('⚠️ ВНИМАНИЕ!\n\nВосстановление из резервной копии ЗАМЕНИТ все текущие данные в базе.\n\nЭто действие необратимо!\n\nРекомендуется создать резервную копию текущего состояния перед восстановлением.\n\nПродолжить?')) {
        return;
    }
    
    // Открываем диалог выбора файла
    document.getElementById('restore-backup-file').click();
}

async function handleRestoreFile(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    // Проверяем формат файла
    if (!file.name.endsWith('.html') && !file.name.endsWith('.json')) {
        showToast('Неподдерживаемый формат файла. Используйте .html или .json', 'error');
        return;
    }
    
    try {
        showToast('Чтение файла резервной копии...', 'success');
        
        const text = await file.text();
        let backupData;
        
        if (file.name.endsWith('.html')) {
            // Извлекаем JSON из HTML
            const match = text.match(/const backupData = ({[\s\S]*?});/);
            if (!match) {
                showToast('Не удалось найти данные в HTML файле', 'error');
                return;
            }
            backupData = JSON.parse(match[1]);
        } else {
            // Прямой JSON
            backupData = JSON.parse(text);
        }
        
        // Проверяем структуру данных
        if (!backupData.backup_date) {
            showToast('Неверная структура файла резервной копии', 'error');
            return;
        }
        
        // Показываем информацию о резервной копии
        const backupDate = new Date(backupData.backup_date).toLocaleString('ru-RU');
        const backupBy = backupData.backup_by || 'Неизвестно';
        
        const stats = [
            `Клиентов: ${backupData.clients?.length || 0}`,
            `Записей: ${backupData.bookings?.length || 0}`,
            `Инструкторов: ${backupData.instructors?.length || 0}`,
            `Машин: ${backupData.vehicles?.length || 0}`,
            `Сертификатов: ${backupData.certificates?.length || 0}`,
        ].join('\n');
        
        if (!confirm(`Информация о резервной копии:\n\nДата создания: ${backupDate}\nСоздал: ${backupBy}\n\n${stats}\n\n⚠️ ВСЕ ТЕКУЩИЕ ДАННЫЕ БУДУТ УДАЛЕНЫ И ЗАМЕНЕН�Это действие необратимо!\n\nПродолжить?`)) {
            return;
        }
        
        const result = await apiPost('/import/full-backup', backupData);
        if (result && result.ok) {
            showToast('Резервная копия успешно восстановлена! Страница перезагрузится.', 'success');
            setTimeout(() => location.reload(), 2000);
        } else {
            showToast('Ошибка при восстановлении резервной копии', 'error');
        }
    } catch (e) {
        showToast(e.message || 'Ошибка загрузки файла резервной копии', 'error');
    }
}
async function loadInstructors() {
    const list = document.getElementById('instructors-list');
    try {
    const data = await apiGet('/instructors');
    if (!data) {
        if (list) list.innerHTML = '<p style="color:var(--danger);text-align:center;padding:40px">Не удалось загрузить инструкторов. Обновите страницу.</p>';
        return;
    }
    const transLabels = { manual: '\u041c\u0435\u0445\u0430\u043d\u0438\u043a\u0430', automatic: '\u0410\u0432\u0442\u043e\u043c\u0430\u0442', both: '\u041c\u0435\u0445. \u0438 \u0430\u0432\u0442.' };
    const lessonLabels = { training: 'Вождение', exam: 'Пробный экзамен', both: 'Вождение и экзамен' };
    if (!data.length) {
        list.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:40px">\u041d\u0435\u0442 \u0438\u043d\u0441\u0442\u0440\u0443\u043a\u0442\u043e\u0440\u043e\u0432</p>';
        return;
    }
    list.innerHTML = data.map(i => {
        const isActive = i.is_active !== false;
        const initials = i.name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
        const toggleLabel = isActive ? '\u0414\u0435\u0430\u043a\u0442\u0438\u0432\u0438\u0440\u043e\u0432\u0430\u0442\u044c' : '\u0410\u043a\u0442\u0438\u0432\u0438\u0440\u043e\u0432\u0430\u0442\u044c';
        const toggleClass = isActive ? 'btn-outline-danger' : 'btn-success';
        const dutyBadge = i.is_duty
            ? '<span class="badge badge-warning" style="margin-left:6px;font-size:0.68rem">\ud83d\udfe1 \u0414\u0435\u0436\u0443\u0440\u043d\u044b\u0439</span>'
            : '';
        const statusHtml = isActive
            ? '<span class="inst-status-badge inst-status-active">\u25cf \u0410\u043a\u0442\u0438\u0432\u0435\u043d</span>'
            : '<span class="inst-status-badge inst-status-inactive">\u25cf \u041d\u0435\u0430\u043a\u0442\u0438\u0432\u0435\u043d</span>';
        const rating = Number(i.rating);
        const ratingHtml = `<span class="inst-rating-badge">\u2605 ${Number.isFinite(rating) ? rating.toFixed(1) : '5.0'}</span>`;
        const descHtml = i.description
            ? `<div class="inst-quote">\u00ab${escapeHtml(i.description)}\u00bb</div>`
            : '';
        const safeName = i.name.replace(/'/g, "\\'");
        return `
        <div class="inst-card${i.is_duty ? ' inst-card-duty' : ''}">
            <div class="inst-header">
                <div class="inst-profile">
                    <div class="inst-avatar">${initials}</div>
                    <div class="inst-name-block">
                        <span class="inst-name">${escapeHtml(i.name)}${dutyBadge}</span>
                        ${statusHtml}
                    </div>
                </div>
                ${ratingHtml}
            </div>
            <div class="inst-specs-grid">
                <div class="inst-spec-item">📋 ${lessonLabels[i.lesson_type] || lessonLabels.both}</div>
                <div class="inst-spec-item">\ud83d\ude97 ${transLabels[i.transmission] || i.transmission}</div>
                <div class="inst-spec-item">\ud83c\udf93 \u0421\u0442\u0430\u0436 ${i.experience_years} \u043b.</div>
                <div class="inst-spec-item">\ud83d\udd50 ${(i.working_hours_start || '09:00').slice(0,5)}\u2013${(i.working_hours_end || '19:00').slice(0,5)}</div>
                <div class="inst-spec-item">\ud83d\udcac ${i.telegram_username ? '@' + i.telegram_username : (i.telegram_id || '\u2014')}</div>
            </div>
            ${descHtml}
            <div class="inst-actions-toolbar">
                <button class="btn btn-outline btn-sm" onclick="editInstructor(${i.id})">\u270f\ufe0f \u0418\u0437\u043c\u0435\u043d\u0438\u0442\u044c</button>
                <button class="btn btn-outline btn-sm" onclick="showInstructorWeek(${i.id})">\ud83d\udcc5 \u041d\u0435\u0434\u0435\u043b\u044f</button>
                <button class="btn ${toggleClass} btn-sm" onclick="toggleInstructorActive(${i.id}, ${!isActive})">${toggleLabel}</button>
                <button class="btn btn-icon btn-outline-danger btn-sm" onclick="deleteInstructor(${i.id}, '${safeName}')" title="\u0423\u0434\u0430\u043b\u0438\u0442\u044c">\ud83d\uddd1\ufe0f</button>
            </div>
        </div>`;
    }).join('');
    } catch (e) {
        console.error('Не удалось загрузить инструкторов', e);
        if (list) list.innerHTML = `<p style="color:var(--danger);text-align:center;padding:40px">Ошибка загрузки: ${escapeHtml(e.message || 'проверьте соединение с сервером')}</p>`;
    }
}

function addKzDays(dateString, offset) {
    const [year, month, day] = dateString.split('-').map(Number);
    const value = new Date(Date.UTC(year, month - 1, day + offset));
    return value.toISOString().slice(0, 10);
}

async function buildOfflineInstructorWeek(instructorId) {
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    const instructor = snapshot?.instructors?.find(item => String(item.id) === String(instructorId));
    if (!snapshot || !instructor) {
        throw new Error('Нет локальной копии инструктора и его расписания. Сначала откройте админку при наличии интернета.');
    }
    const startDate = currentKzClock().date;
    const dates = Array.from({ length: 7 }, (_, offset) => addKzDays(startDate, offset));
    const days = new Map(dates.map(day => [day, []]));
    const addBooking = (booking, source = booking.source || 'telegram') => {
        const activeStatuses = source === 'mobile'
            ? ['pending', 'cancellation_pending', 'reschedule_pending', 'planned', 'confirmed']
            : ['pending', 'cancellation_pending', 'reschedule_pending', 'planned', 'confirmed', 'in_progress'];
        if (String(booking.instructor_id) !== String(instructorId) || !days.has(booking.date) || !activeStatuses.includes(booking.status)) return;
        days.get(booking.date).push({
            id: booking.id, source,
            client_name: booking.client_name || '—', client_phone: booking.client_phone || '',
            service_type: booking.service_type, transmission: booking.transmission, location: locationFull(booking.location),
            start_time: String(booking.start_time || '').slice(0, 5),
            end_time: String(booking.end_time || '').slice(0, 5),
            status: booking.status, price: booking.price,
        });
    };
    (snapshot.bookings || []).forEach(booking => addBooking(booking));
    (snapshot.data?.['/offline-mobile-bookings'] || []).forEach(booking => addBooking(booking, 'mobile'));
    return {
        instructor: { id: instructor.id, name: instructor.name },
        start_date: startDate, end_date: dates[6],
        days: dates.map(date => ({
            date,
            bookings: days.get(date).sort((a, b) => a.start_time.localeCompare(b.start_time)),
        })),
        offline: true,
    };
}

async function showInstructorWeek(instructorId) {
    const panel = document.getElementById('instructor-week-panel');
    const title = document.getElementById('week-panel-title');
    const body = document.getElementById('week-panel-body');
    panel.classList.remove('hidden');
    body.innerHTML = '<div class="week-empty">Загрузка...</div>';
    let data;
    try {
        data = isAdminOffline
            ? await buildOfflineInstructorWeek(instructorId)
            : await apiGet(`/instructors/${instructorId}/week-bookings`);
    } catch (error) {
        if (!isAdminOffline) throw error;
        data = await buildOfflineInstructorWeek(instructorId);
    }
    if (!data) {
        body.innerHTML = '<div class="week-empty">Не удалось загрузить занятость</div>';
        return;
    }
    title.textContent = data.instructor.name;
    const serviceLabels = {training: 'Вождение', exam: 'Пробный экзамен'};
    const transLabels = {manual: 'Механика', automatic: 'Автомат', both: 'Обе'};
    const statusLabels = {planned: 'Запланирована', confirmed: 'Подтверждена', in_progress: 'В процессе'};
    body.innerHTML = data.days.map(day => {
        const dayTitle = formatWeekDate(day.date);
        if (!day.bookings.length) {
            return `<section class="week-day"><h4>${dayTitle}</h4><div class="week-empty">Свободно</div></section>`;
        }
        return `<section class="week-day">
            <h4>${dayTitle}</h4>
            ${day.bookings.map(b => `
                <div class="week-booking">
                    <div class="week-booking-time">${b.start_time}–${b.end_time}</div>
                    <div class="week-booking-main">
                        <strong>${escapeHtml(b.client_name || '—')}</strong>
                        <span>${escapeHtml(b.client_phone || 'телефон не указан')}</span>
                        <span>${serviceLabels[b.service_type] || b.service_type} · ${transLabels[b.transmission] || b.transmission} · ${statusLabels[b.status] || b.status}</span>
                    </div>
                </div>
            `).join('')}
        </section>`;
    }).join('');
}

function closeInstructorWeekPanel() {
    document.getElementById('instructor-week-panel')?.classList.add('hidden');
}

function formatWeekDate(dateStr) {
    const names = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
    const date = new Date(dateStr + 'T00:00:00');
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return `${names[date.getDay()]}, ${day}.${month}`;
}

// State for the instructor editor. These declarations existed in the working
// admin before the redesign; without them the very first click on "Добавить
// инструктора" throws ReferenceError and the form cannot open.
let editingInstructorId = null;
const selectedDaysOff = new Set();
const instructorDailySchedules = new Map();
let currentDailyScheduleMode = 'default';

function showInstructorForm() {
    editingInstructorId = null;
    selectedDaysOff.clear();
    instructorDailySchedules.clear();
    
    document.getElementById('instructor-form-title').textContent = 'Новый инструктор';
    document.getElementById('inst-name').value = '';
    document.getElementById('inst-phone').value = '';
    document.getElementById('inst-tg-id').value = '';
    document.getElementById('inst-tg-user').value = '';
    document.getElementById('inst-trans').value = 'both';
    document.getElementById('inst-lesson-type').value = 'both';
    document.getElementById('inst-gender').value = 'any';
    document.getElementById('inst-exp').value = '0';
    document.getElementById('inst-start').value = '09:00';
    document.getElementById('inst-end').value = '19:00';
    document.getElementById('inst-lunch-start').value = '';
    document.getElementById('inst-lunch-end').value = '';
    document.getElementById('inst-desc').value = '';
    document.getElementById('inst-duty').checked = false;
    document.getElementById('inst-lead').checked = false;
    clearDailyScheduleForm();
    
    renderCalendar();
    const form = document.getElementById('instructor-form');
    form.classList.remove('hidden');
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function hideInstructorForm() {
    document.getElementById('instructor-form').classList.add('hidden');
    editingInstructorId = null;
}

async function editInstructor(id) {
    try {
        const data = await apiGet('/instructors');
        if (!Array.isArray(data)) throw new Error('Не удалось загрузить список инструкторов');
        const i = data.find(x => x.id === id);
        if (!i) throw new Error('Инструктор не найден');

        editingInstructorId = id;
        selectedDaysOff.clear();
        instructorDailySchedules.clear();

        document.getElementById('instructor-form-title').textContent = 'Редактировать инструктора';
        document.getElementById('inst-name').value = i.name;
        document.getElementById('inst-phone').value = i.phone || '';
        document.getElementById('inst-tg-id').value = i.telegram_id || '';
        document.getElementById('inst-tg-user').value = i.telegram_username || '';
        document.getElementById('inst-trans').value = i.transmission;
        document.getElementById('inst-lesson-type').value = i.lesson_type || 'both';
        document.getElementById('inst-gender').value = i.gender || 'any';
        document.getElementById('inst-exp').value = i.experience_years;
        document.getElementById('inst-start').value = (i.working_hours_start || '09:00').slice(0,5);
        document.getElementById('inst-end').value = (i.working_hours_end || '19:00').slice(0,5);
        document.getElementById('inst-lunch-start').value = (i.lunch_start || '').slice(0,5);
        document.getElementById('inst-lunch-end').value = (i.lunch_end || '').slice(0,5);
        document.getElementById('inst-desc').value = i.description || '';
        document.getElementById('inst-duty').checked = i.is_duty || false;
        document.getElementById('inst-lead').checked = i.is_lead || false;

        // График подгружаем дополнительно: сама форма редактирования должна
        // открыться даже если старые данные графика нечитаемы.
        const [daysOff, schedules] = await Promise.all([
            apiGet(`/instructors/${id}/days-off`).catch((e) => {
                console.warn('Не удалось загрузить выходные инструктора', e);
                return [];
            }),
            apiGet(`/instructors/${id}/daily-schedules`).catch((e) => {
                console.warn('Не удалось загрузить дневной график инструктора', e);
                return [];
            }),
        ]);
        if (Array.isArray(daysOff)) daysOff.forEach(d => selectedDaysOff.add(d.date));
        if (Array.isArray(schedules)) schedules.forEach(s => instructorDailySchedules.set(s.schedule_date, s));
        clearDailyScheduleForm();

        renderCalendar();
        const form = document.getElementById('instructor-form');
        form.classList.remove('hidden');
        form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
        console.error('Не удалось открыть форму редактирования инструктора', e);
        showToast(e.message || 'Не удалось открыть инструктора', 'error');
    }
}

function clearDailyScheduleForm() {
    ['daily-schedule-date', 'daily-work-start', 'daily-work-end', 'daily-lunch-start', 'daily-lunch-end'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    document.getElementById('daily-schedule-title').textContent = '—';
    document.getElementById('daily-schedule-empty').classList.remove('hidden');
    document.getElementById('daily-schedule-panel').classList.add('hidden');
    setDailyScheduleMode('default');
}

function setDailyScheduleMode(mode) {
    currentDailyScheduleMode = mode;
    ['default', 'off', 'custom'].forEach(name => {
        const btn = document.getElementById(`schedule-mode-${name}`);
        if (btn) btn.classList.toggle('active', name === mode);
    });
    document.getElementById('daily-custom-fields')?.classList.toggle('hidden', mode !== 'custom');
}

async function saveDailySchedule() {
    if (!editingInstructorId) {
        showToast('Сначала сохраните инструктора', 'error');
        return;
    }
    const scheduleDate = document.getElementById('daily-schedule-date').value;
    if (!scheduleDate) {
        showToast('Выберите дату', 'error');
        return;
    }
    try {
    if (currentDailyScheduleMode === 'default') {
        await apiDelete(`/instructors/${editingInstructorId}/daily-schedules/${scheduleDate}`);
        instructorDailySchedules.delete(scheduleDate);
        selectedDaysOff.delete(scheduleDate);
        showToast('На дату вернули обычный график');
        renderCalendar();
        fillDailyScheduleForm(scheduleDate);
        return;
    }
    const payload = {
        schedule_date: scheduleDate,
        is_day_off: currentDailyScheduleMode === 'off',
        working_hours_start: currentDailyScheduleMode === 'custom' ? (document.getElementById('daily-work-start').value || null) : null,
        working_hours_end: currentDailyScheduleMode === 'custom' ? (document.getElementById('daily-work-end').value || null) : null,
        lunch_start: currentDailyScheduleMode === 'custom' ? (document.getElementById('daily-lunch-start').value || null) : null,
        lunch_end: currentDailyScheduleMode === 'custom' ? (document.getElementById('daily-lunch-end').value || null) : null,
    };
    if (currentDailyScheduleMode === 'custom' && (!payload.working_hours_start || !payload.working_hours_end)) {
        showToast('Укажите время начала и конца работы', 'error');
        return;
    }
    await apiPut(`/instructors/${editingInstructorId}/daily-schedules`, payload);
    instructorDailySchedules.set(scheduleDate, payload);
    if (payload.is_day_off) selectedDaysOff.add(scheduleDate);
    else selectedDaysOff.delete(scheduleDate);
    showToast('Расписание дня сохранено');
    renderCalendar();
    fillDailyScheduleForm(scheduleDate);
    } catch (e) {
        // The API returns every affected booking number. Do not update local
        // state when it refuses a day off, otherwise the calendar lies.
        showToast(e.message || 'Не удалось сохранить расписание дня', 'error');
    }
}

async function toggleInstructorActive(id, active) {
    await apiPut(`/instructors/${id}`, {is_active: active});
    showToast(active ? 'Инструктор активирован' : 'Инструктор деактивирован');
    loadInstructors();
}

async function deleteInstructor(id, name) {
    if (!confirm(`Удалить инструктора "${name}"?\n\nУдаление недоступно только при наличии активных записей. Завершённые записи и история останутся.`)) return;
    try {
        await apiDelete(`/instructors/${id}`);
        showToast('Инструктор удалён');
        loadInstructors();
    } catch (e) {
        showToast(e.message || 'Ошибка удаления', 'error');
    }
}

// --- Fleet ---
let fleetVehicles = [];

function vehicleTransmissionLabel(transmission) {
    return transmission === 'manual' ? 'МКПП' : 'АКПП';
}

async function loadVehicles() {
    const list = document.getElementById('vehicles-list');
    if (!list) return;
    const data = await apiGet('/vehicles');
    if (!data) return;
    fleetVehicles = data;
    if (!fleetVehicles.length) {
        list.innerHTML = '<div class="empty-state">В автопарке пока нет машин. Добавьте первую карточку.</div>';
        return;
    }
    list.innerHTML = fleetVehicles.map(vehicle => `
        <article class="fleet-card" id="vehicle-card-${vehicle.id}">
            <div class="fleet-card-header">
                <div><span class="fleet-icon">🚗</span><strong>${escapeHtml(vehicle.name)}</strong></div>
                <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
                    <span class="fleet-transmission fleet-${vehicle.transmission}">${vehicleTransmissionLabel(vehicle.transmission)}</span>
                    ${vehicle.is_under_repair ? '<span class="badge badge-cancelled">На ремонте</span>' : ''}
                </div>
            </div>
            <div class="fleet-card-actions">
                <button class="btn btn-outline btn-sm" onclick="editVehicle(${vehicle.id})">Редактировать</button>
                <button class="btn ${vehicle.is_under_repair ? 'btn-primary' : 'btn-outline-danger'} btn-sm" onclick="toggleVehicleRepair(${vehicle.id}, ${!vehicle.is_under_repair})">${vehicle.is_under_repair ? 'Вернуть в строй' : 'На ремонте'}</button>
                <button class="btn btn-outline-danger btn-sm" onclick="deleteVehicle(${vehicle.id})">Удалить</button>
            </div>
            <div class="fleet-edit-panel hidden" id="vehicle-edit-${vehicle.id}">
                <div class="form-group"><label>Название машины</label><input id="vehicle-name-${vehicle.id}" value="${escapeHtml(vehicle.name)}" maxlength="100"></div>
                <div class="form-group"><label>Тип КПП</label><select id="vehicle-transmission-${vehicle.id}"><option value="manual" ${vehicle.transmission === 'manual' ? 'selected' : ''}>Механика (МКПП)</option><option value="automatic" ${vehicle.transmission === 'automatic' ? 'selected' : ''}>Автомат (АКПП)</option></select></div>
                <div class="fleet-edit-actions"><button class="btn btn-primary btn-sm" onclick="saveVehicle(${vehicle.id})">Сохранить</button><button class="btn btn-outline btn-sm" onclick="editVehicle(${vehicle.id})">Отмена</button></div>
            </div>
        </article>
    `).join('');
}

function editVehicle(id) {
    document.getElementById(`vehicle-edit-${id}`)?.classList.toggle('hidden');
}

async function saveVehicle(id) {
    const name = document.getElementById(`vehicle-name-${id}`)?.value.trim();
    const transmission = document.getElementById(`vehicle-transmission-${id}`)?.value;
    if (!name) return showToast('Укажите название машины', 'error');
    try {
        await apiPut(`/vehicles/${id}`, { name, transmission });
        showToast('Карточка машины обновлена');
        await loadVehicles();
    } catch (error) {
        showToast(error.message || 'Не удалось сохранить машину', 'error');
    }
}

async function addVehicle() {
    const name = prompt('Название машины', `Машина ${fleetVehicles.length + 1}`);
    if (name === null) return;
    if (!name.trim()) return showToast('Укажите название машины', 'error');
    const transmission = confirm('Это машина с МКПП?\n\n«ОК» — МКПП, «Отмена» — АКПП.') ? 'manual' : 'automatic';
    try {
        await apiPost('/vehicles', { name: name.trim(), transmission });
        showToast('Машина добавлена');
        await loadVehicles();
    } catch (error) {
        showToast(error.message || 'Не удалось добавить машину', 'error');
    }
}

async function deleteVehicle(id) {
    const vehicle = fleetVehicles.find(item => item.id === id);
    if (!confirm(`Удалить карточку «${vehicle?.name || 'машины'}»? Исторические записи сохранятся без привязки к машине.`)) return;
    try {
        await apiDelete(`/vehicles/${id}`);
        showToast('Машина удалена');
        await loadVehicles();
    } catch (error) {
        showToast(error.message || 'Нельзя удалить машину с активными записями', 'error');
    }
}

async function toggleVehicleRepair(id, isUnderRepair) {
    const vehicle = fleetVehicles.find(item => item.id === id);
    const action = isUnderRepair ? 'поставить на ремонт' : 'вернуть в строй';
    if (!confirm(`${action[0].toUpperCase()}${action.slice(1)} машину «${vehicle?.name || ''}»?`)) return;
    try {
        await apiPut(`/vehicles/${id}/repair`, { is_under_repair: isUnderRepair });
        showToast(isUnderRepair ? 'Машина снята со свободных слотов' : 'Машина возвращена в доступные слоты');
        await loadVehicles();
    } catch (error) {
        showToast(error.message || 'Не удалось изменить статус машины', 'error');
    }
}

async function saveInstructor() {
    // Empty strings must be preserved on update so optional values can be cleared.
    const lunchStart = document.getElementById('inst-lunch-start').value;
    const lunchEnd = document.getElementById('inst-lunch-end').value;
    const payload = {
        name: document.getElementById('inst-name').value,
        phone: document.getElementById('inst-phone').value.trim(),
        telegram_id: document.getElementById('inst-tg-id').value.trim(),
        // Пустая строка очищает поле; @ добавляется только при отображении.
        telegram_username: document.getElementById('inst-tg-user').value.trim().replace(/^@+/, ''),
        transmission: document.getElementById('inst-trans').value,
        lesson_type: document.getElementById('inst-lesson-type').value,
        gender: document.getElementById('inst-gender').value,
        experience_years: parseInt(document.getElementById('inst-exp').value) || 0,
        working_hours_start: document.getElementById('inst-start').value,
        working_hours_end: document.getElementById('inst-end').value,
        lunch_start: lunchStart,
        lunch_end: lunchEnd,
        days_off: '', // Оставляем пустым, теперь используем отдельную таблицу
        description: document.getElementById('inst-desc').value.trim(),
        is_duty: document.getElementById('inst-duty').checked,
        is_lead: document.getElementById('inst-lead').checked,
    };
    
    if (!payload.name.trim()) {
        showToast('Укажите ФИО инструктора', 'error');
        return;
    }
    if (instructorSaveInProgress) return;
    instructorSaveInProgress = true;
    try {
        let instructorId = editingInstructorId;
        if (editingInstructorId) {
            await apiPut(`/instructors/${editingInstructorId}`, payload);
            showToast('Инструктор обновлён');
        } else {
            const result = await apiPost('/instructors', payload);
            instructorId = result?.id;
            if (!instructorId) throw new Error('Сервер не вернул идентификатор инструктора');
            showToast('Инструктор добавлен');
        }
        await apiPut(`/instructors/${instructorId}/days-off`, {
            days_off_dates: Array.from(selectedDaysOff)
        });
        hideInstructorForm();
        loadInstructors();
    } catch (e) {
        showToast(e.message || 'Не удалось сохранить инструктора', 'error');
    } finally {
        instructorSaveInProgress = false;
    }
}

// --- Analytics ---
let analyticsRevenueData = null;
let analyticsRevenuePeriod = 'all';
let analyticsRevenueRefreshTimer = null;
const ANALYTICS_REVENUE_REFRESH_MS = 3 * 60 * 60 * 1000;

function formatRevenueAmount(value) {
    return `${Number(value || 0).toLocaleString('ru-RU')} ₸`;
}

function formatRevenueAxis(value) {
    const amount = Number(value || 0);
    if (amount >= 1000000) return `${(amount / 1000000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} млн`;
    if (amount >= 1000) return `${Math.round(amount / 1000).toLocaleString('ru-RU')} тыс`;
    return amount.toLocaleString('ru-RU');
}

function revenuePointLabel(timestamp, period) {
    const value = new Date(timestamp);
    if (period === 'month') {
        const nominalEnd = new Date(value.getTime() + 6 * 24 * 60 * 60 * 1000);
        const dataUpdatedAt = new Date(analyticsRevenueData?.updated_at || Date.now());
        const end = nominalEnd > dataUpdatedAt ? dataUpdatedAt : nominalEnd;
        const startLabel = value.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Asia/Almaty' });
        const endLabel = end.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Asia/Almaty' });
        return `${startLabel}–${endLabel}`;
    }
    const options = period === 'day'
        ? { hour: '2-digit', minute: '2-digit' }
        : period === 'week'
        ? { weekday: 'short', day: '2-digit', month: 'short' }
        : period === 'all'
        ? { day: '2-digit', month: 'short', year: '2-digit' }
        : { day: '2-digit', month: 'short' };
    return value.toLocaleString('ru-RU', { ...options, timeZone: 'Asia/Almaty' }).replace('.', '');
}

function renderProfitabilityList(containerId, items) {
    const container = document.getElementById(containerId);
    if (!container) return;
    if (!Array.isArray(items) || !items.length) {
        container.innerHTML = '<p style="color:var(--text-muted);font-size:.78rem;">Пока нет завершённых записей</p>';
        return;
    }
    container.innerHTML = items.map((item, index) => `
        <div class="profitability-item">
          <div class="profitability-item-label"><span class="profitability-rank">${index + 1}</span>${escapeHtml(item.label || '—')}</div>
          <div class="profitability-item-value">
            <strong>${formatRevenueAmount(item.revenue)}</strong>
            <small>${Number(item.bookings || 0).toLocaleString('ru-RU')} записей</small>
          </div>
        </div>`).join('');
}

function renderRevenueAnalytics() {
    const chart = document.getElementById('chart-revenue-analytics');
    const total = document.getElementById('analytics-revenue-total');
    const updated = document.getElementById('analytics-revenue-updated');
    document.querySelectorAll('[data-revenue-period]').forEach(button => {
        button.classList.toggle('active', button.dataset.revenuePeriod === analyticsRevenuePeriod);
    });
    renderProfitabilityList('analytics-profitable-hours', analyticsRevenueData?.profitable_hours);
    renderProfitabilityList('analytics-profitable-days', analyticsRevenueData?.profitable_days);

    const periodData = analyticsRevenueData?.periods?.[analyticsRevenuePeriod];
    const points = Array.isArray(periodData?.points) ? periodData.points : [];
    if (total) total.textContent = formatRevenueAmount(periodData?.total_revenue);
    if (updated) {
        const refreshHours = Number(analyticsRevenueData?.refresh_interval_hours || 3);
        updated.textContent = analyticsRevenueData?.updated_at
            ? `Обновлено ${new Date(analyticsRevenueData.updated_at).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' })} · шкала ${periodData?.granularity_label || 'по интервалам'} · автообновление ${refreshHours} ч.`
            : 'Данные автоматически обновляются каждые 3 часа';
    }
    if (!chart) return;
    if (!points.length) {
        chart.innerHTML = '<p style="color:var(--text-muted);text-align:center;padding:90px 12px;">Пока нет данных для графика</p>';
        return;
    }

    const width = 1000;
    const height = 360;
    const padding = { top: 18, right: 82, bottom: 38, left: 18 };
    const plotWidth = width - padding.left - padding.right;
    const lineBottom = 250;
    const lineHeight = lineBottom - padding.top;
    const volumeTop = 274;
    const volumeBottom = 318;
    const revenues = points.map(point => Number(point.revenue || 0));
    const minRevenue = Math.min(...revenues);
    const maxRevenue = Math.max(...revenues);
    const spread = maxRevenue - minRevenue;
    const scalePadding = spread > 0 ? spread * .12 : Math.max(Math.abs(maxRevenue) * .15, 1000);
    const axisMin = Math.max(0, minRevenue - scalePadding);
    const axisMax = Math.max(axisMin + 1, maxRevenue + scalePadding);
    const xAt = index => points.length === 1
        ? padding.left + plotWidth / 2
        : padding.left + index * plotWidth / (points.length - 1);
    const yAt = value => padding.top + (axisMax - Number(value || 0)) * lineHeight / (axisMax - axisMin);
    const coordinates = points.map((point, index) => [xAt(index), yAt(point.revenue)]);
    const linePath = coordinates.map(([x, y], index) => `${index ? 'L' : 'M'} ${x.toFixed(2)} ${y.toFixed(2)}`).join(' ');
    const areaPath = `${linePath} L ${coordinates.at(-1)[0].toFixed(2)} ${lineBottom} L ${coordinates[0][0].toFixed(2)} ${lineBottom} Z`;
    const grid = Array.from({ length: 5 }, (_, index) => {
        const ratio = index / 4;
        const y = padding.top + lineHeight * ratio;
        const value = axisMax - (axisMax - axisMin) * ratio;
        return `<line class="analytics-chart-grid" x1="${padding.left}" y1="${y}" x2="${width - padding.right}" y2="${y}"></line>
          <text class="analytics-chart-label" x="${width - padding.right + 10}" y="${y + 4}">${escapeHtml(formatRevenueAxis(value))}</text>`;
    }).join('');
    const labelCount = Math.min(points.length, analyticsRevenuePeriod === 'week' ? 7 : analyticsRevenuePeriod === 'month' ? 5 : 6);
    const labelIndexes = [...new Set(Array.from({ length: labelCount }, (_, index) =>
        Math.round(index * (points.length - 1) / Math.max(1, labelCount - 1))))];
    const xLabels = labelIndexes.map(index => `
        <line class="analytics-chart-grid analytics-chart-grid-vertical" x1="${xAt(index)}" y1="${padding.top}" x2="${xAt(index)}" y2="${volumeBottom}"></line>
        <text class="analytics-chart-label" x="${xAt(index)}" y="${height - 12}" text-anchor="middle">${escapeHtml(revenuePointLabel(points[index].timestamp, analyticsRevenuePeriod))}</text>`).join('');
    const maxBookings = Math.max(...points.map(point => Number(point.bookings || 0)), 1);
    const barWidth = Math.max(1.5, Math.min(18, plotWidth / Math.max(points.length, 1) * .62));
    const volumeBars = points.map((point, index) => {
        const bookings = Number(point.bookings || 0);
        const barHeight = bookings ? Math.max(2, bookings * (volumeBottom - volumeTop) / maxBookings) : 1;
        const previousRevenue = index ? Number(points[index - 1].revenue || 0) : Number(point.revenue || 0);
        const direction = Number(point.revenue || 0) >= previousRevenue ? 'up' : 'down';
        const title = `${revenuePointLabel(point.timestamp, analyticsRevenuePeriod)} · ${bookings.toLocaleString('ru-RU')} завершённых записей`;
        return `<rect class="analytics-volume-bar ${direction}" x="${(xAt(index) - barWidth / 2).toFixed(2)}" y="${(volumeBottom - barHeight).toFixed(2)}" width="${barWidth.toFixed(2)}" height="${barHeight.toFixed(2)}"><title>${escapeHtml(title)}</title></rect>`;
    }).join('');
    const pointStep = Math.max(1, Math.ceil(points.length / 96));
    const markers = points.map((point, index) => {
        if (index % pointStep !== 0 && index !== points.length - 1) return '';
        const previousRevenue = index ? Number(points[index - 1].revenue || 0) : Number(point.revenue || 0);
        const direction = Number(point.revenue || 0) >= previousRevenue ? 'up' : 'down';
        const title = `${revenuePointLabel(point.timestamp, analyticsRevenuePeriod)} · выручка ${formatRevenueAmount(point.revenue)} · записей ${Number(point.bookings || 0).toLocaleString('ru-RU')}`;
        return `<circle class="analytics-chart-point ${direction}" cx="${xAt(index)}" cy="${yAt(point.revenue)}" r="4"><title>${escapeHtml(title)}</title></circle>`;
    }).join('');
    chart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="График выручки за ${escapeHtml(periodData.label || '')}">
        <defs><linearGradient id="analyticsRevenueGradient" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#64748b" stop-opacity=".16"></stop><stop offset="100%" stop-color="#64748b" stop-opacity=".01"></stop></linearGradient></defs>
        ${grid}${xLabels}<path class="analytics-chart-area" d="${areaPath}"></path><path class="analytics-chart-line" d="${linePath}"></path>${markers}${volumeBars}
      </svg>`;
}

function clearAnalyticsRevenueRefresh() {
    if (analyticsRevenueRefreshTimer) {
        clearTimeout(analyticsRevenueRefreshTimer);
        analyticsRevenueRefreshTimer = null;
    }
}

function scheduleAnalyticsRevenueRefresh() {
    clearAnalyticsRevenueRefresh();
    analyticsRevenueRefreshTimer = setTimeout(async () => {
        analyticsRevenueRefreshTimer = null;
        if (document.querySelector('.page.active')?.id !== 'page-analytics') return;
        try {
            const revenueData = await apiGet('/analytics/revenue');
            if (revenueData) {
                analyticsRevenueData = revenueData;
                renderRevenueAnalytics();
            }
        } catch (error) {
            console.error('Не удалось обновить график выручки', error);
        }
        scheduleAnalyticsRevenueRefresh();
    }, ANALYTICS_REVENUE_REFRESH_MS);
}

function setRevenuePeriod(period) {
    if (!['day', 'week', 'month', 'all'].includes(period)) return;
    analyticsRevenuePeriod = period;
    renderRevenueAnalytics();
}

// --- Загрузка автоинструкторов: сегодня, неделя, 30 дней или свой период ---
const INSTRUCTOR_LOAD_SPANS = { today: 1, week: 7, month: 30 };
let instructorLoadMode = 'month';
let instructorLoadRangeFrom = null;
let instructorLoadRangeTo = null;

function instructorLoadRangeFor(mode = instructorLoadMode, from = instructorLoadRangeFrom, to = instructorLoadRangeTo) {
    const today = currentKzClock().date;
    if (mode === 'range') {
        const start = from || addKzDays(today, -29);
        const end = to || today;
        return start <= end ? { from: start, to: end } : { from: end, to: start };
    }
    const span = INSTRUCTOR_LOAD_SPANS[mode] || INSTRUCTOR_LOAD_SPANS.month;
    return { from: addKzDays(today, -(span - 1)), to: today };
}

// Тот же период считаем и по адресу запроса: офлайн-снимок обязан совпадать с сервером.
function instructorLoadRangeFromPath(path) {
    const query = new URLSearchParams(String(path).split('?')[1] || '');
    const today = currentKzClock().date;
    const from = query.get('from');
    const to = query.get('to') || today;
    if (!from) return { from: addKzDays(to, -29), to };
    return from <= to ? { from, to } : { from: to, to: from };
}

function instructorLoadPath(range = instructorLoadRangeFor()) {
    return `/analytics/instructor-load?from=${range.from}&to=${range.to}`;
}

function instructorLoadCaption(range) {
    const format = value => String(value).split('-').reverse().join('.');
    const start = Date.parse(`${range.from}T00:00:00Z`);
    const end = Date.parse(`${range.to}T00:00:00Z`);
    const days = Math.max(1, Math.round((end - start) / 86400000) + 1);
    return `${format(range.from)} — ${format(range.to)} · ${days} дн.`;
}

function renderInstructorLoadBlock(load) {
    const container = document.getElementById('instructor-load-chart');
    const caption = document.getElementById('instructor-load-range');
    if (caption) caption.textContent = instructorLoadCaption(instructorLoadRangeFor());
    if (!container) return;
    if (!load || !load.length) {
        container.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:20px;">Нет занятий за выбранный период</p>';
        return;
    }
    const maxBookings = Math.max(...load.map(item => Number(item.bookings) || 0), 1);
    container.innerHTML = load.map(item => {
        const bookings = Number(item.bookings) || 0;
        const width = Math.round((bookings / maxBookings) * 100);
        return `<div class="load-bar-container">
            <div class="load-bar-label">
                <span style="font-weight:600;color:var(--text-main);">${escapeHtml(item.name)}</span>
                <span style="color:var(--text-muted);font-size:12px;"><strong>${bookings}</strong> занятий</span>
            </div>
            <div class="load-bar">
                <div class="load-bar-fill" style="width:${width}%">${bookings > 0 ? bookings : ''}</div>
            </div>
        </div>`;
    }).join('');
}

async function refreshInstructorLoad() {
    const range = instructorLoadRangeFor();
    const caption = document.getElementById('instructor-load-range');
    if (caption) caption.textContent = instructorLoadCaption(range);
    const load = await apiGet(instructorLoadPath(range)).catch(() => null);
    renderInstructorLoadBlock(load);
}

function markInstructorLoadMode(mode) {
    document.querySelectorAll('#instructor-load-switch button').forEach(button => {
        button.classList.toggle('active', button.dataset.instructorMode === mode);
    });
}

function setInstructorLoadMode(mode) {
    instructorLoadMode = mode;
    const box = document.getElementById('instructor-load-range-box');
    if (mode === 'range') {
        const fromInput = document.getElementById('instructor-load-from');
        const toInput = document.getElementById('instructor-load-to');
        const fallback = instructorLoadRangeFor('month');
        if (fromInput && !fromInput.value) fromInput.value = instructorLoadRangeFrom || fallback.from;
        if (toInput && !toInput.value) toInput.value = instructorLoadRangeTo || fallback.to;
        instructorLoadRangeFrom = fromInput?.value || fallback.from;
        instructorLoadRangeTo = toInput?.value || fallback.to;
    }
    if (box) box.classList.toggle('hidden', mode !== 'range');
    markInstructorLoadMode(mode);
    refreshInstructorLoad();
}

function applyInstructorLoadRange() {
    const fromInput = document.getElementById('instructor-load-from');
    const toInput = document.getElementById('instructor-load-to');
    if (!fromInput?.value || !toInput?.value) {
        showToast('Укажите обе даты периода', 'error');
        return;
    }
    instructorLoadMode = 'range';
    instructorLoadRangeFrom = fromInput.value;
    instructorLoadRangeTo = toInput.value;
    markInstructorLoadMode('range');
    refreshInstructorLoad();
}

async function loadAnalytics() {
    loadAnalyticsFinance();
    const [heatmap, load, bookings, sourceData, genderData, revenueData, instructorSelection] = await Promise.all([
        apiGet('/analytics/heatmap'),
        apiGet(instructorLoadPath()),
        apiGet('/bookings').catch(() => []),
        apiGet('/analytics/booking-sources/extended').catch(() => null),
        apiGet('/analytics/gender').catch(() => null),
        apiGet('/analytics/revenue').catch(() => null),
        apiGet('/analytics/instructor-selection').catch(() => null)
    ]);

    const instructorSelectionBody = document.getElementById('instructor-selection-analytics');
    if (instructorSelectionBody) {
        if (Array.isArray(instructorSelection) && instructorSelection.length) {
            instructorSelectionBody.innerHTML = instructorSelection.map(item => `
                <tr>
                    <td>${escapeHtml(item.name || '—')}</td>
                    <td>${Number(item.auto || 0).toLocaleString('ru-RU')}</td>
                    <td>${Number(item.choice || 0).toLocaleString('ru-RU')}</td>
                </tr>
            `).join('');
        } else {
            instructorSelectionBody.innerHTML = '<tr><td colspan="3" style="text-align:center;color:var(--text-muted)">Нет данных</td></tr>';
        }
    }

    analyticsRevenueData = revenueData;
    renderRevenueAnalytics();
    scheduleAnalyticsRevenueRefresh();

    const renderSource = (key, data, period = 'all') => {
        const hasData = data && typeof data === 'object';
        const count = Number(data?.count || 0);
        const percent = Number(data?.percent || 0);
        const suffix = period === 'all' ? key : `${key}-${period}`;
        const countEl = document.getElementById(`analytics-source-${suffix}`);
        const percentEl = document.getElementById(`analytics-source-${suffix}-pct`);
        const barEl = document.getElementById(`analytics-source-${suffix}-bar`);
        if (countEl) countEl.textContent = hasData ? `${percent.toLocaleString('ru-RU')}%` : '—';
        if (percentEl) percentEl.textContent = hasData ? `${count.toLocaleString('ru-RU')} записей` : 'Нет данных';
        if (barEl) barEl.style.width = hasData ? `${Math.min(100, Math.max(0, percent))}%` : '0%';
    };
    const allSourceData = sourceData?.periods?.all;
    const todaySourceData = sourceData?.periods?.today;
    renderSource('telegram', todaySourceData?.telegram, 'today');
    renderSource('mobile', todaySourceData?.mobile, 'today');
    renderSource('manual', todaySourceData?.manual, 'today');
    renderSource('telegram', allSourceData?.telegram);
    renderSource('mobile', allSourceData?.mobile);
    renderSource('manual', allSourceData?.manual);
    const sourceTotalToday = document.getElementById('analytics-sources-total-today');
    const sourceTotalAll = document.getElementById('analytics-sources-total-all');
    if (sourceTotalToday) sourceTotalToday.textContent = todaySourceData
        ? `${Number(todaySourceData.total || 0).toLocaleString('ru-RU')} записей`
        : 'Нет данных';
    if (sourceTotalAll) sourceTotalAll.textContent = allSourceData
        ? `${Number(allSourceData.total || 0).toLocaleString('ru-RU')} записей`
        : 'Нет данных';

    const clientLessons = sourceData?.client_lessons;
    const clientLessonsAvailable = clientLessons && typeof clientLessons === 'object';
    const averageEl = document.getElementById('analytics-client-lessons-average');
    const averageDetailEl = document.getElementById('analytics-client-lessons-average-detail');
    const maximumEl = document.getElementById('analytics-client-lessons-maximum');
    const completedTotalEl = document.getElementById('analytics-client-lessons-total');
    if (averageEl) averageEl.textContent = clientLessonsAvailable
        ? Number(clientLessons.average_per_client || 0).toLocaleString('ru-RU', { maximumFractionDigits: 1 })
        : '—';
    if (averageDetailEl) averageDetailEl.textContent = clientLessonsAvailable
        ? `${Number(clientLessons.clients_counted || 0).toLocaleString('ru-RU')} клиентов учтено`
        : 'Нет данных';
    if (maximumEl) maximumEl.textContent = clientLessonsAvailable
        ? Number(clientLessons.maximum_per_client || 0).toLocaleString('ru-RU')
        : '—';
    if (completedTotalEl) completedTotalEl.textContent = clientLessonsAvailable
        ? `${Number(clientLessons.completed_lessons || 0).toLocaleString('ru-RU')} завершённых занятий`
        : 'Нет данных';

    const renderGender = (key, data) => {
        const ready = genderData?.status === 'ready';
        const percent = Number(data?.percent || 0);
        const percentEl = document.getElementById(`analytics-gender-${key}`);
        const countEl = document.getElementById(`analytics-gender-${key}-count`);
        const barEl = document.getElementById(`analytics-gender-${key}-bar`);
        if (percentEl) percentEl.textContent = ready ? `${percent.toLocaleString('ru-RU')}%` : '—';
        if (countEl) countEl.textContent = ready
            ? `${Number(data?.count || 0).toLocaleString('ru-RU')} клиентов`
            : 'Расчёт ещё не выполнен';
        if (barEl) barEl.style.width = ready ? `${Math.min(100, Math.max(0, percent))}%` : '0%';
    };
    renderGender('male', genderData?.male);
    renderGender('female', genderData?.female);
    renderGender('unknown', genderData?.unknown);
    const genderUpdatedEl = document.getElementById('analytics-gender-updated');
    if (genderUpdatedEl) {
        genderUpdatedEl.textContent = genderData?.status === 'ready' && genderData?.updated_at
            ? `Обновлено: ${new Date(genderData.updated_at).toLocaleString('ru-RU')}`
            : 'Ожидает первого расчёта';
    }
    
    // 2. Services Split (Training vs Exam)
    const trainEl = document.getElementById('analytics-training-pct');
    const examEl = document.getElementById('analytics-exam-pct');
    if (trainEl && examEl) {
        if (Array.isArray(bookings) && bookings.length > 0) {
            const trainingCount = bookings.filter(b => b.service_type !== 'exam').length;
            const examCount = bookings.filter(b => b.service_type === 'exam').length;
            const total = trainingCount + examCount || 1;
            const trainPct = Math.round((trainingCount / total) * 100);
            const examPct = 100 - trainPct;
            trainEl.textContent = `${trainPct}%`;
            examEl.textContent = `${examPct}%`;
        } else {
            trainEl.textContent = '85%';
            examEl.textContent = '15%';
        }
    }

    // 3. Heatmap
    const hc = document.getElementById('heatmap-container');
    if (hc) {
        if (heatmap && heatmap.length) {
            const maxCount = Math.max(...heatmap.map(h => h.count), 1);
            let html = '';
            const byDate = {};
            heatmap.forEach(h => { 
                if (!byDate[h.date]) byDate[h.date] = []; 
                byDate[h.date].push(h); 
            });
            
            const lastDays = Object.entries(byDate).slice(-7);
            if (lastDays.length > 0) {
                lastDays.forEach(([d, hours]) => {
                    const dayName = hours[0]?.day_name || d;
                    html += `<div style="display:flex;flex-direction:column;align-items:center;gap:3px;">
                        <div style="font-size:11.5px;font-weight:700;color:var(--text-main);padding:4px 0;">${escapeHtml(dayName)}</div>`;
                    for (let h = 9; h <= 20; h++) {
                        const entry = hours.find(x => x.hour === h);
                        const count = entry ? entry.count : 0;
                        const intensity = count / maxCount;
                        const bg = count === 0 
                            ? '#f1f5f9' 
                            : `rgba(37, 99, 235, ${Math.min(1, 0.25 + intensity * 0.75)})`;
                        const textColor = count === 0 ? '#94a3b8' : '#ffffff';
                        html += `<div class="heatmap-cell" style="background:${bg};color:${textColor}" title="${h}:00 — ${count} записей">${count > 0 ? count : ''}</div>`;
                    }
                    html += `</div>`;
                });
                hc.innerHTML = html;
            } else {
                hc.innerHTML = '<p style="color:var(--text-secondary);grid-column:1/-1;text-align:center;padding:20px;">Нет данных о занятиях</p>';
            }
        } else { 
            hc.innerHTML = '<p style="color:var(--text-secondary);grid-column:1/-1;text-align:center;padding:20px;">Нет данных о занятиях</p>'; 
        }
    }

    // 4. Instructor Load
    renderInstructorLoadBlock(load);
}

// --- Packages ---
async function loadPackages() {
    const container = document.getElementById('page-packages');
    if (!container) return;

    let packagesHtml = '';
    try {
        const pkgs = await apiGet('/packages');
        if (pkgs && pkgs.length) {
            packagesHtml = `<div class="card" style="margin-bottom:20px">
                <div class="card-header"><div class="card-title">📦 Пакеты занятий</div></div>
                <div id="packages-list">${pkgs.map(p => `<div class="inst-card package-card">
                    <div class="inst-info">
                        <h3>${escapeHtml(p.name)}${p.code ? ` · <code>${escapeHtml(p.code)}</code>` : ''}</h3>
                        <p>${p.sessions_count} занятий · ${p.price.toLocaleString()} ₸ · ${p.validity_days || 30} дней · ${p.bonus_exam ? 'пробный экзамен в подарок' : 'без бонусного экзамена'} · ${p.is_active ? 'Активен' : 'Неактивен'}${p.description ? ' · ' + escapeHtml(p.description) : ''}</p>
                        <p class="assignment-line">${p.assigned_client_name ? `👤 Закреплён: <strong>${escapeHtml(p.assigned_client_name)}</strong>${p.assigned_client_phone ? ` · ${escapeHtml(p.assigned_client_phone)}` : ''}` : '◌ Пока не закреплён за клиентом'}</p>
                    </div>
                    <div style="display:flex;gap:4px">
                        <button class="btn btn-outline btn-sm" onclick="deletePackage(${p.id})">🗑️</button>
                    </div>
                </div>`).join('')}</div>
            </div>`;
        }
    } catch(e) {}

    const certData = await apiGet('/certificates');
    let certHtml = '';
    if (certData && certData.length) {
        certHtml = certData.map(c => `<div class="inst-card package-card">
            <div class="inst-info">
                <h3>${escapeHtml(c.code)}</h3>
                <p>${c.nominal.toLocaleString()} ₸ · Остаток: ${c.remaining.toLocaleString()} ₸ · ${c.is_used ? 'Использован' : 'Активен'}</p>
                <p class="assignment-line">${c.client_name ? `👤 Закреплён: <strong>${escapeHtml(c.client_name)}</strong>${c.client_phone ? ` · ${escapeHtml(c.client_phone)}` : ''}` : '◌ Пока не закреплён за клиентом'}</p>
            </div>
            <button class="btn btn-danger btn-sm" onclick="deleteCertificate(${c.id})">Удалить</button>
        </div>`).join('');
    } else {
        certHtml = '<p style="color:var(--text-secondary)">Нет сертификатов</p>';
    }

    const existingGrid = container.querySelector('.grid-2');
    const existingCertList = container.querySelector('#certificates-list');
    if (existingGrid) {
        const pkgContainer = existingGrid.previousElementSibling;
        if (pkgContainer && pkgContainer.id === 'packages-section') {
            pkgContainer.innerHTML = packagesHtml;
        } else {
            const div = document.createElement('div');
            div.id = 'packages-section';
            div.innerHTML = packagesHtml;
            container.insertBefore(div, existingGrid);
        }
    }
    if (existingCertList) existingCertList.innerHTML = certHtml;
    await loadCertificateRequests(container);
}

async function loadCertificateRequests(container) {
    const data = await apiGet('/certificate-requests');
    if (!data) return;
    let block = container.querySelector('#certificate-requests-section');
    if (!block) {
        block = document.createElement('div');
        block.id = 'certificate-requests-section';
        container.insertBefore(block, container.firstChild);
    }
    const items = data.items || [];
    updateNavBadge('packages', items.length);
    block.innerHTML = `<div class="card" style="margin-bottom:20px"><div class="card-header"><div class="card-title">⏳ Заявки на активацию сертификатов</div></div>${items.length ? items.map(r => `<div class="inst-card"><div class="inst-info"><h3>${escapeHtml(r.client_name)} · ${escapeHtml(r.code_entered)}</h3><p>${r.matched ? `✅ Код соответствует (${r.certificate_nominal?.toLocaleString()} ₸)` : '❌ Код не соответствует сертификатам'}</p></div><div style="display:flex;gap:6px"><button class="btn btn-success btn-sm" ${r.matched ? '' : 'disabled'} onclick="resolveCertificateRequest(${r.id},'confirm')">Подтвердить</button><button class="btn btn-outline-danger btn-sm" onclick="resolveCertificateRequest(${r.id},'reject')">Отклонить</button></div></div>`).join('') : '<p style="color:var(--text-secondary);padding:12px">Нет заявок на подтверждение</p>'}</div>`;
}

async function createPackage(sessionsCount = 6) {
    const offers = {
        6: {
            name: 'Пакет 6 занятий', sessions_count: 6, price: 40000,
            validity_days: 30, bonus_exam: false,
            description: '6 занятий по 1 часу на площадке, цена часа ниже разовой.'
        },
        10: {
            name: 'Пакет 10 занятий', sessions_count: 10, price: 65000,
            validity_days: 30, bonus_exam: false,
            description: '10 занятий по 1 часу на площадке, самая выгодная цена часа.'
        }
    };
    const offer = offers[sessionsCount];
    if (!offer) {
        showToast('Неизвестный пакет', 'error');
        return;
    }
    try {
        const result = await apiPost('/packages', offer);
        const resultEl = document.getElementById('package-result');
        if (resultEl) resultEl.innerHTML = `✅ Пакет выпущен. Код: <strong>${escapeHtml(result.code || '')}</strong>`;
        showToast('Пакет выпущен');
        loadPackages();
    } catch (e) { showToast(e.message || 'Не удалось выпустить пакет', 'error'); }
}

async function resolveCertificateRequest(id, action) {
    try {
        await apiPost(`/certificate-requests/${id}/confirm`, { action });
        showToast(action === 'confirm' ? 'Сертификат подтверждён' : 'Заявка отклонена');
        loadPackages();
    } catch (e) { showToast(e.message, 'error'); }
}

async function deletePackage(id) {
    if (!confirm('Удалить пакет?')) return;
    try {
        await apiDelete(`/packages/${id}`);
        showToast('Пакет удалён');
        loadPackages();
    } catch(e) { showToast(e.message, 'error'); }
}

async function loadCertificates() {
    const data = await apiGet('/certificates');
    if (!data) return;
    const list = document.getElementById('certificates-list');
    if (!data.length) { list.innerHTML = '<p style="color:var(--text-secondary)">Нет сертификатов</p>'; return; }
    list.innerHTML = data.map(c => `<div class="inst-card">
        <div class="inst-info">
            <h3>${escapeHtml(c.code)}</h3>
            <p>${c.nominal.toLocaleString()} ₸ · Остаток: ${c.remaining.toLocaleString()} ₸ · ${c.is_used ? 'Использован' : 'Активен'}${c.client_name ? ' · Клиент: ' + escapeHtml(c.client_name) : ''}</p>
        </div>
        <button class="btn btn-danger btn-sm" onclick="deleteCertificate(${c.id})">Удалить</button>
    </div>`).join('');
}

async function createCertificate() {
    const nominal = parseInt(document.getElementById('cert-nominal').value);
    if (![3500, 5000, 7000, 10000].includes(nominal)) { showToast('Сертификат может быть на 3500, 5000, 7000 или 10000 ₸', 'error'); return; }
    try {
        const data = await apiPost('/certificates', {nominal});
        document.getElementById('cert-result').innerHTML = `<div class="alert alert-success">Код: <strong>${escapeHtml(data.code)}</strong> · Номинал: ${data.nominal} ₸</div>`;
        document.getElementById('cert-nominal').value = '';
        loadCertificates();
    } catch (e) { showToast(e.message, 'error'); }
}

async function deleteCertificate(id) {
    if (!confirm('Удалить сертификат?')) return;
    try {
        await apiDelete(`/certificates/${id}`);
        showToast('Сертификат удалён');
        loadCertificates();
    } catch (e) { showToast(e.message, 'error'); }
}

// --- FAQ ---
async function loadFaq() {
    const data = await apiGet('/faq');
    if (!data) return;
    const list = document.getElementById('faq-list');
    if (!data.length) { list.innerHTML = '<p style="color:var(--text-secondary)">Нет вопросов</p>'; return; }
    list.innerHTML = data.map(f => `<div class="faq-admin-item">
        <div style="flex:1;min-width:0">
            <h4>${escapeHtml(f.question)}</h4>
            <p>${escapeHtml(f.answer)}</p>
        </div>
        <div class="faq-actions">
            <button class="btn btn-outline btn-sm" onclick="editFaq(${f.id})">✏️</button>
            <button class="btn btn-danger btn-sm" onclick="deleteFaq(${f.id})">🗑️</button>
        </div>
    </div>`).join('');
}

async function createFaq() {
    const q = document.getElementById('faq-q').value;
    const a = document.getElementById('faq-a').value;
    if (!q || !a) { showToast('Заполните вопрос и ответ', 'error'); return; }
    await apiPost('/faq', {question: q, answer: a});
    showToast('Вопрос добавлен');
    document.getElementById('faq-q').value = '';
    document.getElementById('faq-a').value = '';
    loadFaq();
}

async function editFaq(id) {
    const data = await apiGet('/faq');
    if (!data) return;
    const item = data.find(f => f.id === id);
    if (!item) { showToast('Вопрос не найден', 'error'); return; }

    document.getElementById('modal-title').textContent = 'Редактировать вопрос';
    document.getElementById('modal-body').innerHTML = `
        <div class="form-group">
            <label>Вопрос</label>
            <input type="text" id="edit-faq-question" value="${escapeHtml(item.question)}">
        </div>
        <div class="form-group">
            <label>Ответ</label>
            <textarea id="edit-faq-answer" rows="4">${escapeHtml(item.answer)}</textarea>
        </div>
    `;
    document.getElementById('modal-save-btn').style.display = 'block';
    document.getElementById('modal-save-btn').onclick = async () => {
        const question = document.getElementById('edit-faq-question').value.trim();
        const answer = document.getElementById('edit-faq-answer').value.trim();
        if (!question || !answer) { showToast('Заполните вопрос и ответ', 'error'); return; }
        try {
            await apiPut(`/faq/${id}`, { question, answer });
            showToast('Вопрос обновлён');
            closeModal();
            loadFaq();
        } catch (e) {
            showToast(e.message, 'error');
        }
    };
    document.getElementById('app-modal').classList.remove('hidden');
}

async function deleteFaq(id) {
    if (!confirm('Удалить этот вопрос?')) return;
    await apiDelete(`/faq/${id}`);
    showToast('Вопрос удалён');
    loadFaq();
}

// --- Archive ---
async function loadArchive() {
    const button = document.getElementById('archive-completed-btn');
    const container = document.getElementById('archive-list');
    if (!button || !container) return;

    button.disabled = true;
    container.innerHTML = '<p style="color:var(--text-secondary);padding:16px 0;">Загрузка архива...</p>';
    try {
        const bookings = await apiGet('/bookings/archive');
        if (!Array.isArray(bookings)) throw new Error('Сервер вернул некорректные данные архива');
        if (!bookings.length) {
            container.innerHTML = '<p style="color:var(--text-secondary);padding:16px 0;">В архиве пока нет записей.</p>';
            return;
        }
        container.innerHTML = `
            <p style="color:var(--text-secondary);margin:0 0 12px;">Загружено записей: ${bookings.length}</p>
            <div class="table-container table-wrapper">
              <table class="data-table">
                <thead><tr><th>Дата</th><th>Время</th><th>Клиент</th><th>Инструктор</th><th>Услуга</th><th>КПП</th><th>Площадка</th><th>Статус</th><th>Оплата</th></tr></thead>
                <tbody>${bookings.map(booking => `<tr>
                    <td>${escapeHtml(booking.date || '—')}</td>
                    <td>${escapeHtml(String(booking.start_time || '—').slice(0, 5))}</td>
                    <td><strong>${escapeHtml(booking.client_name || '—')}</strong><br><small style="color:var(--text-secondary)">${escapeHtml(booking.client_phone || '')}</small></td>
                    <td>${escapeHtml(booking.instructor_name || '—')}</td>
                    <td>${booking.service_type === 'training' ? 'Обучение' : booking.service_type === 'exam' ? 'Экзамен' : escapeHtml(booking.service_type || '—')}</td>
                    <td>${booking.transmission === 'manual' ? 'МКПП' : booking.transmission === 'automatic' ? 'АКПП' : escapeHtml(booking.transmission || '—')}</td>
                    <td>${escapeHtml(locationShort(booking.location))}</td>
                    <td>${statusBadge(booking.status)}</td>
                    <td>${paymentSummary(booking)}</td>
                </tr>`).join('')}</tbody>
              </table>
            </div>`;
    } catch (error) {
        container.innerHTML = `<p style="color:var(--danger);padding:16px 0;">${escapeHtml(error.message || 'Не удалось выгрузить архив')}</p>`;
    } finally {
        button.disabled = false;
    }
}

async function loadArchivedLogSection(kind) {
    const button = document.getElementById(`archive-${kind}-btn`);
    const container = document.getElementById('archive-list');
    if (!button || !container) return;

    button.disabled = true;
    container.innerHTML = '<p style="color:var(--text-secondary);padding:16px 0;">Загрузка архива...</p>';
    try {
        const rows = await apiGet(`/logs/archive/${kind === 'events' ? 'events' : 'audit'}`);
        if (!Array.isArray(rows)) throw new Error('Сервер вернул некорректные данные архива');
        const isAudit = kind === 'audit';
        const title = isAudit ? 'Архив аудита' : 'Архив событий';
        if (!rows.length) {
            container.innerHTML = `<p style="color:var(--text-secondary);padding:16px 0;">В ${isAudit ? 'архиве аудита' : 'архиве событий'} пока нет записей.</p>`;
            return;
        }
        container.innerHTML = `
            <p style="color:var(--text-secondary);margin:0 0 12px;">${title}: ${rows.length} записей</p>
            <div class="table-container table-wrapper">
              <table class="data-table">
                <thead><tr><th>Дата и время</th><th>${isAudit ? 'Администратор' : 'Источник'}</th><th>${isAudit ? 'Действие' : 'Событие'}</th><th>Описание</th><th>Клиент</th><th>Запись</th></tr></thead>
                <tbody>${rows.map(row => `<tr>
                    <td>${escapeHtml(String(row.created_at || '—').replace('T', ' ').slice(0, 19))}</td>
                    <td>${escapeHtml(isAudit ? (row.admin_username || '—') : (row.event_source || '—'))}</td>
                    <td>${escapeHtml(isAudit ? (row.action || '—') : (row.event_type || '—'))}</td>
                    <td>${escapeHtml(isAudit ? (row.details || '—') : (row.message || '—'))}</td>
                    <td>${escapeHtml(String(row.client_id || '—'))}</td>
                    <td>${escapeHtml(String(row.booking_id || '—'))}</td>
                </tr>`).join('')}</tbody>
              </table>
            </div>`;
    } catch (error) {
        container.innerHTML = `<p style="color:var(--danger);padding:16px 0;">${escapeHtml(error.message || 'Не удалось загрузить архив')}</p>`;
    } finally {
        button.disabled = false;
    }
}

async function loadArchivedAudit() {
    return loadArchivedLogSection('audit');
}

async function loadArchivedEvents() {
    return loadArchivedLogSection('events');
}

// --- Notifications ---
async function loadNotifications() {
    const data = await apiGet('/notifications');
    if (!data) return;
    const list = document.getElementById('notifications-list');
    if (!data.length) { list.innerHTML = '<p style="color:var(--text-secondary)">Пока нет действий клиентов</p>'; return; }
    const icons = {
        low_rating: '⚠️', new_booking: '📋', edit_booking: '✏️',
        reassign_booking: '🔄', booking_rescheduled: '🔄', booking_cancelled: '❌',
        booking_confirmed: '✅', new_client: '👤', no_show: '🚫',
        rating_given: '⭐', app_rating_given: '⭐', lesson_completed: '🏁',
        booking_cancellation_requested: '❌', booking_cancellation_revoked: '↩️',
        booking_reschedule_requested: '🔄', booking_attendance_confirmed: '✅',
        client_registered: '👤', client_profile_linked: '🔗', client_profile_reactivated: '👤',
        client_profile_updated: '✏️', client_avatar_updated: '🖼️', client_avatar_removed: '🖼️',
        client_support_message: '💬', client_support_closed: '💬',
        package_requested: '📦', certificate_activation_requested: '🎟️',
    };
    list.innerHTML = data.map(n => `<div class="notif-item notif-${n.type}">
        <div class="notif-icon">${icons[n.type]||'🔔'}</div>
        <div class="notif-body">
            <h4>${escapeHtml(n.message)}</h4>
            <p>${new Date(n.created_at).toLocaleString('ru-RU')}</p>
        </div>
    </div>`).join('');
}

// --- Audit ---
async function loadAudit() {
    const data = await apiGet('/audit-logs');
    if (!data) return;
    
    const tbody = document.querySelector('#audit-table tbody');
    const mobileCards = document.getElementById('audit-mobile-cards');
    
    if (!data.length) { 
        tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--text-secondary);padding:32px">Нет записей</td></tr>'; 
        if (mobileCards) mobileCards.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:32px">Нет событий</p>';
        return; 
    }
    
    // Desktop таблица
    tbody.innerHTML = data.map(l => `<tr>
        <td>${new Date(l.created_at).toLocaleString('ru-RU')}</td>
        <td>${escapeHtml(l.action || 'Системное действие')}</td>
        <td><strong>${escapeHtml(l.admin_username || 'Система')}</strong></td>
        <td style="color:var(--text-secondary)">${escapeHtml(l.details || '—')}</td>
    </tr>`).join('');
    
    // Mobile карточки
    if (mobileCards) {
        mobileCards.innerHTML = data.map(l => `
            <div class="mobile-card">
                <div class="mobile-card-header">
                    <div class="mobile-card-title">${escapeHtml(l.action || 'Системное действие')}</div>
                    <span style="font-size:11px;color:var(--text-secondary)">${new Date(l.created_at).toLocaleString('ru-RU', {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})}</span>
                </div>
                <div class="mobile-card-row">
                    <span class="mobile-card-label">Администратор:</span>
                    <span class="mobile-card-value"><strong>${escapeHtml(l.admin_username || 'Система')}</strong></span>
                </div>
                ${l.details ? `
                <div class="mobile-card-row">
                    <span class="mobile-card-label">Описание:</span>
                    <span class="mobile-card-value" style="font-size:12px">${escapeHtml(l.details)}</span>
                </div>
                ` : ''}
            </div>
        `).join('');
    }
}

// --- Settings ---
async function loadSettings() {
    const data = await apiGet('/settings/exam-sensors');
    const input = document.getElementById('exam-sensor-capacity');
    if (input && data) input.value = data.capacity;
}

async function saveExamSensorCapacity() {
    const input = document.getElementById('exam-sensor-capacity');
    const capacity = Number(input?.value);
    if (!Number.isInteger(capacity) || capacity < 0 || capacity > 99) {
        showToast('Укажите целое количество от 0 до 99', 'error');
        return;
    }
    const result = await apiPut('/settings/exam-sensors', { capacity });
    input.value = result.capacity;
    showToast('Количество комплектов датчиков сохранено');
}

async function changePassword() {
    const oldP = document.getElementById('old-pass').value;
    const newP = document.getElementById('new-pass').value;
    if (!oldP || !newP) { showToast('Заполните оба поля', 'error'); return; }
    const res = await apiPost('/change-password', {old_password: oldP, new_password: newP});
    if (res.ok) {
        showToast('Пароль изменён');
        document.getElementById('old-pass').value = '';
        document.getElementById('new-pass').value = '';
    } else {
        showToast('Ошибка: неверный текущий пароль', 'error');
    }
}


// --- Финансы: выручка по периодам (дашборд и аналитика) ---
let financeMode = 'month';
let financeAnchor = new Date();
let financeRangeFrom = null;
let financeRangeTo = null;
let dashboardFinanceAnchor = new Date();

function financeIsoDate(value) {
    const d = value instanceof Date ? value : new Date(value);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function financeMoney(value) {
    return (Number(value) || 0).toLocaleString('ru-RU') + ' ₸';
}

function financeShiftAnchor(anchor, mode, delta) {
    if (mode === 'day') return new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + delta);
    if (mode === 'year') return new Date(anchor.getFullYear() + delta, 0, 1);
    return new Date(anchor.getFullYear(), anchor.getMonth() + delta, 1);
}

function financeQueryFor(mode, anchor, rangeFrom, rangeTo) {
    const params = { mode: mode };
    if (mode === 'range') {
        if (rangeFrom) params.from = rangeFrom;
        if (rangeTo) params.to = rangeTo;
    } else {
        params.anchor = financeIsoDate(anchor);
    }
    return params;
}

async function fetchFinance(params) {
    const query = new URLSearchParams(params);
    return apiGet('/analytics/finance?' + query.toString()).catch(() => null);
}

function financePeriodCard(period, isCurrent, pastBadge, currentBadge) {
    const badge = isCurrent
        ? '<span class="badge badge-success">' + (currentBadge || 'текущий') + '</span>'
        : '<span class="badge badge-info">' + (pastBadge || 'прошлый') + '</span>';
    return '<div class="finance-month ' + (isCurrent ? 'current' : 'past') + '">'
        + '<div class="finance-month-head"><span class="finance-month-name">' + escapeHtml(period.label) + '</span>' + badge + '</div>'
        + '<div class="finance-kv"><span>Выручка</span><strong class="big">' + financeMoney(period.revenue) + '</strong></div>'
        + '<div class="finance-kv"><span>Занятий</span><strong>' + (period.lessons || 0) + '</strong></div>'
        + '<div class="finance-kv"><span>Средний чек</span><strong>' + financeMoney(period.avg_check) + '</strong></div>'
        + '<div class="finance-kv"><span>Отменено / неявок</span><strong>' + (period.cancelled || 0) + ' / ' + (period.no_show || 0) + '</strong></div>'
        + '<div class="finance-kv"><span>Новых клиентов</span><strong>' + (period.new_clients || 0) + '</strong></div>'
        + '</div>';
}

function financeBreakdownCard(current, previous) {
    let diff = '<span class="badge badge-info">нет данных для сравнения</span>';
    if (previous && previous.revenue) {
        const percent = Math.round((current.revenue - previous.revenue) / previous.revenue * 100);
        diff = percent >= 0
            ? '<span class="badge badge-success">+' + percent + '% к прошлому периоду</span>'
            : '<span class="badge badge-danger">' + percent + '% к прошлому периоду</span>';
    }
    return '<div class="finance-month wide">'
        + '<div class="finance-month-head"><span class="finance-month-name">Из чего состоит выручка выбранного периода</span>' + diff + '</div>'
        + '<div class="finance-kv"><span>Занятия (наличные и переводы)</span><strong>' + financeMoney(current.lessons_money) + '</strong></div>'
        + '<div class="finance-kv"><span>Пакеты (продажа)</span><strong>' + financeMoney(current.packages_money) + '</strong></div>'
        + '<div class="finance-kv"><span>Сертификаты (выпуск)</span><strong>' + financeMoney(current.certificates_money) + '</strong></div>'
        + '<div class="finance-kv"><span>Оплачено сертификатом или пакетом</span><strong class="muted">'
        + (current.covered_lessons || 0) + ' занятий · повторно не считается</strong></div>'
        + '</div>';
}

function renderFinanceChart(chartId, labelsId, points) {
    const chart = document.getElementById(chartId);
    const labels = document.getElementById(labelsId);
    if (!chart || !labels) return;
    let max = 1;
    (points || []).forEach(p => { max = Math.max(max, p.current || 0, p.previous || 0); });
    chart.innerHTML = (points || []).map(p => {
        const currentHeight = Math.round((p.current || 0) / max * 100);
        const previousHeight = Math.round((p.previous || 0) / max * 100);
        return '<div class="finance-bar-group">'
            + '<div class="finance-bar past" style="height:' + previousHeight + '%" title="Прошлый период: ' + financeMoney(p.previous) + '"></div>'
            + '<div class="finance-bar current" style="height:' + currentHeight + '%" title="Выбранный период: ' + financeMoney(p.current) + '"></div>'
            + '</div>';
    }).join('');
    labels.innerHTML = (points || []).map(p => '<span>' + escapeHtml(String(p.label)) + '</span>').join('');
}

function setFinanceText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

async function loadDashboardFinance() {
    const data = await fetchFinance(financeQueryFor('month', dashboardFinanceAnchor));
    if (!data) return;
    const cols = document.getElementById('dash-finance-cols');
    if (cols) {
        cols.innerHTML = financePeriodCard(data.previous, false, 'прошлый месяц', '')
            + financePeriodCard(data.current, true, '', 'текущий месяц');
    }
    setFinanceText('dash-finance-label', data.current.label + ' · прошлый: ' + data.previous.label);
    renderFinanceChart('dash-finance-chart', 'dash-finance-labels', data.points);
    setFinanceText('dash-losses-label', data.current.label);
    setFinanceText('dash-cancelled', data.current.cancelled || 0);
    setFinanceText('dash-no-show', data.current.no_show || 0);
    setFinanceText('dash-lost', financeMoney(((data.current.cancelled || 0) + (data.current.no_show || 0)) * (data.current.avg_check || 0)));
    setFinanceText('dash-average', financeMoney(data.current.avg_check));
    setFinanceText('dash-average-diff', data.previous.avg_check
        ? 'в прошлом месяце ' + financeMoney(data.previous.avg_check)
        : 'нет данных за прошлый месяц');
}

function shiftDashboardMonth(delta) {
    dashboardFinanceAnchor = financeShiftAnchor(dashboardFinanceAnchor, 'month', delta);
    loadDashboardFinance();
}

async function loadAnalyticsFinance() {
    const data = await fetchFinance(financeQueryFor(financeMode, financeAnchor, financeRangeFrom, financeRangeTo));
    if (!data) return;
    setFinanceText('finance-label', data.label);
    setFinanceText('finance-granularity', data.granularity_label);
    setFinanceText('finance-all-time', financeMoney(data.all_time_revenue));
    const cols = document.getElementById('finance-cols');
    if (cols) {
        cols.innerHTML = financePeriodCard(data.previous, false, '', '')
            + financePeriodCard(data.current, true, '', '')
            + financeBreakdownCard(data.current, data.previous);
    }
    renderFinanceChart('finance-chart', 'finance-labels', data.points);
    const box = document.getElementById('finance-range-box');
    if (box) box.classList.toggle('hidden', financeMode !== 'range');
    if (financeMode === 'range') {
        const fromInput = document.getElementById('finance-from');
        const toInput = document.getElementById('finance-to');
        if (fromInput && !fromInput.value) fromInput.value = data.current.start;
        if (toInput && !toInput.value) toInput.value = data.current.end;
    }
    document.querySelectorAll('#finance-mode-switch button').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.financeMode === financeMode);
    });
}

function setFinanceMode(mode) {
    if (['day', 'month', 'year', 'range'].indexOf(mode) === -1) return;
    financeMode = mode;
    if (mode === 'range') {
        const fromInput = document.getElementById('finance-from');
        const toInput = document.getElementById('finance-to');
        if (fromInput && !fromInput.value) fromInput.value = financeIsoDate(new Date(financeAnchor.getFullYear(), financeAnchor.getMonth(), 1));
        if (toInput && !toInput.value) toInput.value = financeIsoDate(new Date());
        financeRangeFrom = fromInput ? fromInput.value : null;
        financeRangeTo = toInput ? toInput.value : null;
    }
    loadAnalyticsFinance();
}

function shiftFinancePeriod(delta) {
    if (financeMode === 'range') {
        showToast('Для произвольного периода выберите даты и нажмите «Показать»', 'error');
        return;
    }
    financeAnchor = financeShiftAnchor(financeAnchor, financeMode, delta);
    loadAnalyticsFinance();
}

function applyFinanceRange() {
    const fromInput = document.getElementById('finance-from');
    const toInput = document.getElementById('finance-to');
    if (!fromInput || !toInput || !fromInput.value || !toInput.value) {
        showToast('Укажите обе даты диапазона', 'error');
        return;
    }
    financeMode = 'range';
    financeRangeFrom = fromInput.value;
    financeRangeTo = toInput.value;
    loadAnalyticsFinance();
}

// --- Support ---
let currentDialogUserId = null;
let currentDialogSignature = null;
let currentSupportChannel = 'clients';

function switchSupportChannel(channel) {
    if (broadcastMode) {
        showToast('Сначала выключите режим рассылки', 'error');
        return;
    }
    currentSupportChannel = channel;
    currentDialogUserId = null;
    document.getElementById('support-tab-clients')?.classList.toggle('active', channel === 'clients');
    document.getElementById('support-tab-instructors')?.classList.toggle('active', channel === 'instructors');
    const title = document.getElementById('support-list-title');
    if (title) title.textContent = channel === 'clients' ? 'Диалоги с клиентами' : 'Инструкторы';
    document.getElementById('chat-empty').classList.remove('hidden');
    document.getElementById('chat-active').classList.add('hidden');
    document.getElementById('chat-close-button')?.classList.add('hidden');
    loadSupport();
}

async function loadSupport() {
    // В режиме рассылки левый список — это база клиентов, а не список диалогов.
    if (broadcastMode) {
        await loadBroadcastClients();
        return;
    }
    const dialogs = await apiGet(currentSupportChannel === 'clients' ? '/support/dialogs' : '/support/instructors/dialogs');
    if (!dialogs) return;
    const list = document.getElementById('support-dialogs');
    if (!dialogs.length) {
        list.innerHTML = '<p style="color:var(--text-secondary);padding:32px 16px;text-align:center">Нет диалогов</p>';
        return;
    }
    list.innerHTML = dialogs.map(d => {
        const initial = escapeHtml(d.user_name ? d.user_name.charAt(0).toUpperCase() : '?');
        const isActive = currentDialogUserId === d.user_id;
        const channelBadge = d.channel === 'telegram' ? '<span style="font-size:10px;background:#0088cc;color:#fff;padding:1px 5px;border-radius:3px;margin-left:4px">TG</span>' : '';
        return `
        <div class="support-dialog-item ${d.has_new ? 'has-new' : ''} ${isActive ? 'active' : ''}" onclick="openDialog(${d.user_id})">
            <div class="dialog-avatar">${initial}</div>
            <div class="dialog-info">
                <div class="dialog-header">
                    <strong class="dialog-name">${escapeHtml(d.user_name)}${channelBadge}</strong>
                    <span class="dialog-time">${d.last_message_at ? new Date(d.last_message_at).toLocaleString('ru-RU', {day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}) : ''}</span>
                </div>
                <div class="dialog-preview">${escapeHtml(d.last_message || 'Нет сообщений')}</div>
            </div>
            ${d.has_new ? `<div class="dialog-unread-badge">${d.unread_from_user}</div>` : ''}
            <button class="dialog-delete-btn" onclick="event.stopPropagation();deleteDialog(${d.user_id})" title="Удалить диалог">🗑️</button>
        </div>`;
    }).join('');
}

async function openDialog(userId) {
    const sameDialog = currentDialogUserId === userId;
    currentDialogUserId = userId;
    const data = await apiGet(currentSupportChannel === 'clients' ? `/support/dialogs/${userId}` : `/support/instructors/dialogs/${userId}`);
    if (!data) return;

    document.getElementById('chat-empty').classList.add('hidden');
    document.getElementById('chat-active').classList.remove('hidden');
    document.getElementById('chat-user-name').textContent = data.user.name;
    document.getElementById('chat-user-contacts').textContent = data.user.phone || '—';
    document.getElementById('chat-close-button')?.classList.toggle(
        'hidden', currentSupportChannel !== 'clients' || !data.user.support_chat_is_open,
    );

    const chatMessages = document.getElementById('chat-messages');
    const lastMessage = data.messages.length ? data.messages[data.messages.length - 1] : null;
    const signature = currentSupportChannel + ':' + userId + ':' + data.messages.length + ':' + (lastMessage ? lastMessage.id : 0);
    if (signature !== currentDialogSignature) {
        // Перерисовываем только когда переписка изменилась: иначе опрос каждые
        // 8 секунд сбрасывал бы прокрутку, пока администратор читает историю.
        const wasAtBottom = !sameDialog
            || (chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight) < 40;
        const previousScrollTop = chatMessages.scrollTop;
        currentDialogSignature = signature;
        chatMessages.innerHTML = data.messages.map(m => `
        <div class="chat-message ${m.sender === 'admin' ? 'chat-message-admin' : 'chat-message-user'}">
            <div class="chat-message-text">${escapeHtml(m.text)}</div>
            <div class="chat-message-time">${new Date(m.created_at).toLocaleString('ru')}</div>
        </div>
    `).join('');
        chatMessages.scrollTop = wasAtBottom ? chatMessages.scrollHeight : previousScrollTop;
    }

    // Сервер отметил прочитанными только сообщения этого диалога. Сразу
    // пересчитываем общий бейдж и список, не затрагивая остальные чаты.
    await pollNotificationCounts();
    await loadSupport();
}

async function sendReply() {
    if (!currentDialogUserId) return;
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;

    // Текст, вставленный кнопкой рассылки, уходит без служебной приписки.
    const payload = { text };
    if (broadcastTextInserted && currentSupportChannel === 'clients') payload.raw = true;

    const result = await apiPost(currentSupportChannel === 'clients' ? `/support/dialogs/${currentDialogUserId}/reply` : `/support/instructors/dialogs/${currentDialogUserId}/reply`, payload);
    if (!result) return;

    broadcastTextInserted = false;
    input.value = '';
    openDialog(currentDialogUserId);  // Refresh chat
}

async function closeSupportChat() {
    if (currentSupportChannel !== 'clients' || !currentDialogUserId) return;
    if (!confirm('Завершить чат с клиентом?')) return;
    const result = await apiPost(`/support/dialogs/${currentDialogUserId}/close`, {});
    if (!result) return;
    showToast('Чат завершён');
    await openDialog(currentDialogUserId);
}

async function deleteDialog(userId) {
    const userName = document.getElementById('chat-user-name')?.textContent || 'этим пользователем';
    if (!confirm(`Удалить диалог с "${userName}"?\n\nВсе сообщения будут удалены.`)) return;
    try {
        await apiDelete(currentSupportChannel === 'clients' ? `/support/dialogs/${userId}` : `/support/instructors/dialogs/${userId}`);
        showToast('Диалог удалён');
        if (currentDialogUserId === userId) {
            currentDialogUserId = null;
            document.getElementById('chat-empty').classList.remove('hidden');
            document.getElementById('chat-active').classList.add('hidden');
        }
        loadSupport();
    } catch (e) {
        showToast(e.message, 'error');
    }
}

// Enter для отправки
document.getElementById('chat-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendReply();
    }
});

// --- Режим рассылки (вкладка «Поддержка») ---
let broadcastMode = false;
let broadcastClients = [];
let broadcastText = '';
let broadcastSelectedClientId = null;
let broadcastSelectedChannel = null;
let broadcastWhatsappNumber = null;
let broadcastLastSignature = '';
let broadcastTextInserted = false;
let broadcastCooldownUntil = 0;
let broadcastCooldownTimer = null;
const BROADCAST_COOLDOWN_SECONDS = 30;

function broadcastSentCount() {
    return broadcastClients.filter(c => c.is_sent).length;
}

function broadcastChannelStats() {
    // Признак канала тот же, что и у значка TG/WA в списке клиентов.
    const stats = { telegram: { sent: 0, total: 0 }, whatsapp: { sent: 0, total: 0 } };
    broadcastClients.forEach(c => {
        const channel = c.channel === 'telegram' ? 'telegram' : 'whatsapp';
        stats[channel].total += 1;
        if (c.is_sent) stats[channel].sent += 1;
    });
    return stats;
}

function setBroadcastStatText(elementId, value) {
    const el = document.getElementById(elementId);
    if (el) el.textContent = String(value);
}

function updateBroadcastProgress() {
    const el = document.getElementById('broadcast-progress');
    if (el) el.textContent = 'Отправлено ' + broadcastSentCount() + ' из ' + broadcastClients.length;
    // Отдельные счётчики по каналам: админ видит, сколько отправлено в Telegram и WhatsApp.
    const stats = broadcastChannelStats();
    setBroadcastStatText('broadcast-sent-telegram', stats.telegram.sent);
    setBroadcastStatText('broadcast-total-telegram', stats.telegram.total);
    setBroadcastStatText('broadcast-sent-whatsapp', stats.whatsapp.sent);
    setBroadcastStatText('broadcast-total-whatsapp', stats.whatsapp.total);
}

function toggleBroadcastMode(enabled) {
    broadcastMode = !!enabled;
    document.getElementById('broadcast-banner')?.classList.toggle('hidden', !broadcastMode);
    document.getElementById('broadcast-panel')?.classList.toggle('hidden', !broadcastMode);
    document.getElementById('page-support')?.classList.toggle('broadcast-on', broadcastMode);
    document.getElementById('support-tab-instructors')?.classList.toggle('hidden', broadcastMode);
    if (broadcastMode) {
        currentSupportChannel = 'clients';
        currentDialogUserId = null;
        document.getElementById('support-tab-clients')?.classList.add('active');
        document.getElementById('chat-active')?.classList.add('hidden');
        document.getElementById('chat-empty')?.classList.remove('hidden');
        document.getElementById('broadcast-whatsapp')?.classList.add('hidden');
        document.getElementById('broadcast-chat-bar')?.classList.add('hidden');
        broadcastLastSignature = '';
        try {
            const savedCooldown = Number(localStorage.getItem('broadcastCooldownUntil') || 0);
            if (savedCooldown > Date.now()) broadcastCooldownUntil = savedCooldown;
        } catch (e) { /* приватный режим браузера — таймер просто начнётся заново */ }
        updateBroadcastCooldownUI();
        loadBroadcastSettings();
        loadBroadcastClients();
        showToast('Режим рассылки включён');
    } else {
        broadcastSelectedClientId = null;
        broadcastSelectedChannel = null;
        broadcastWhatsappNumber = null;
        broadcastTextInserted = false;
        document.getElementById('broadcast-cooldown')?.classList.add('hidden');
        document.getElementById('broadcast-whatsapp')?.classList.add('hidden');
        document.getElementById('broadcast-chat-bar')?.classList.add('hidden');
        loadSupport();
        showToast('Режим рассылки выключен');
    }
}

async function loadBroadcastSettings() {
    const data = await apiGet('/support/broadcast/settings');
    if (!data) return;
    broadcastText = data.text || '';
    const area = document.getElementById('broadcast-text');
    if (area && document.activeElement !== area) area.value = broadcastText;
    showBroadcastSavedAt(data.updated_at);
}

function showBroadcastSavedAt(iso) {
    const stamp = document.getElementById('broadcast-saved-at');
    if (!stamp) return;
    stamp.textContent = (broadcastText && iso)
        ? 'Сохранено: ' + new Date(iso).toLocaleString('ru')
        : 'Текст ещё не сохранён';
}

async function saveBroadcastText() {
    const area = document.getElementById('broadcast-text');
    if (!area) return;
    const button = document.getElementById('broadcast-save-btn');
    if (button) button.disabled = true;
    try {
        const data = await apiPut('/support/broadcast/settings', { text: area.value });
        if (!data) return;
        broadcastText = data.text || '';
        showBroadcastSavedAt(data.updated_at);
        showToast('Текст рассылки сохранён');
    } finally {
        if (button) button.disabled = false;
    }
}

function broadcastSignature() {
    return broadcastClients.map(c => c.client_id + ':' + (c.is_sent ? 1 : 0) + ':' + (c.unread_from_user || 0)).join(',');
}

function rememberBroadcastList() {
    broadcastLastSignature = broadcastSignature();
}

async function loadBroadcastClients() {
    const data = await apiGet('/support/broadcast/clients');
    if (!data) return;
    broadcastClients = data.clients || [];
    updateBroadcastProgress();
    // Полная перерисовка каждые 8 секунд съедала бы клик администратора,
    // поэтому список обновляем только при реальном изменении данных.
    if (broadcastSignature() !== broadcastLastSignature) {
        broadcastLastSignature = broadcastSignature();
        renderBroadcastList();
    }
}

function renderBroadcastList() {
    const list = document.getElementById('support-dialogs');
    if (!list) return;
    const scrollTop = list.scrollTop;
    if (!broadcastClients.length) {
        list.innerHTML = '<p style="color:var(--text-secondary);padding:32px 16px;text-align:center">Подходящих клиентов нет</p>';
        return;
    }
    list.innerHTML = broadcastClients.map(c => {
        const initial = escapeHtml(c.name ? c.name.charAt(0).toUpperCase() : '?');
        const active = broadcastSelectedClientId === c.client_id ? ' active' : '';
        const sent = c.is_sent ? ' is-sent' : '';
        const channel = c.channel === 'telegram'
            ? '<span class="broadcast-channel broadcast-channel-tg">TG</span>'
            : '<span class="broadcast-channel broadcast-channel-wa">WA</span>';
        const badge = c.is_sent ? '<span class="broadcast-sent-badge">✓ Отправлено</span>' : '';
        const unread = c.unread_from_user ? '<div class="dialog-unread-badge">' + c.unread_from_user + '</div>' : '';
        return '<div class="support-dialog-item broadcast-item' + active + sent + '" data-client-id="' + c.client_id + '" onclick="selectBroadcastClient(' + c.client_id + ')">'
            + '<div class="dialog-avatar">' + initial + '</div>'
            + '<div class="dialog-info">'
            + '<div class="dialog-header"><strong class="dialog-name">' + escapeHtml(c.name) + channel + '</strong>' + badge + '</div>'
            + '<div class="dialog-preview">' + escapeHtml(c.phone || '—') + '</div>'
            + '</div>' + unread + '</div>';
    }).join('');
    list.scrollTop = scrollTop;
}

function updateBroadcastListItem(clientId) {
    const client = broadcastClients.find(c => c.client_id === clientId);
    const item = document.querySelector('.broadcast-item[data-client-id="' + clientId + '"]');
    if (!client || !item) return;
    item.classList.toggle('is-sent', !!client.is_sent);
    const header = item.querySelector('.dialog-header');
    let badge = item.querySelector('.broadcast-sent-badge');
    if (client.is_sent && !badge && header) {
        badge = document.createElement('span');
        badge.className = 'broadcast-sent-badge';
        badge.textContent = '✓ Отправлено';
        header.appendChild(badge);
    } else if (!client.is_sent && badge) {
        badge.remove();
    }
    rememberBroadcastList();
}

function updateBroadcastStatusUI(isSent) {
    ['broadcast-status-toggle', 'broadcast-wa-status-toggle'].forEach(id => {
        const input = document.getElementById(id);
        if (input) input.checked = !!isSent;
    });
    ['broadcast-status-text', 'broadcast-wa-status-text'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.textContent = isSent ? 'Отправлено' : 'Не отправлено';
        el.classList.toggle('is-sent', !!isSent);
    });
}

async function selectBroadcastClient(clientId) {
    const client = broadcastClients.find(c => c.client_id === clientId);
    if (!client) return;
    broadcastSelectedClientId = clientId;
    broadcastSelectedChannel = client.channel;
    broadcastWhatsappNumber = client.whatsapp_number || null;
    broadcastTextInserted = false;
    document.querySelectorAll('.broadcast-item').forEach(item => {
        item.classList.toggle('active', Number(item.dataset.clientId) === clientId);
    });
    if (client.channel === 'telegram') {
        document.getElementById('broadcast-whatsapp')?.classList.add('hidden');
        await openDialog(clientId);
        document.getElementById('broadcast-chat-bar')?.classList.remove('hidden');
    } else {
        currentDialogUserId = null;
        document.getElementById('chat-active')?.classList.add('hidden');
        document.getElementById('chat-empty')?.classList.add('hidden');
        document.getElementById('broadcast-chat-bar')?.classList.add('hidden');
        document.getElementById('broadcast-whatsapp')?.classList.remove('hidden');
        const name = document.getElementById('broadcast-wa-name');
        if (name) name.textContent = client.name;
        const phone = document.getElementById('broadcast-wa-phone');
        if (phone) phone.textContent = client.phone || 'Номер не указан';
        const open = document.getElementById('broadcast-wa-open');
        if (open) {
            open.title = client.whatsapp_number ? '' : 'У клиента нет корректного номера телефона';
        }
        updateBroadcastCooldownUI();
    }
    updateBroadcastStatusUI(!!client.is_sent);
}

async function setBroadcastStatus(isSent) {
    if (!broadcastSelectedClientId) return;
    const clientId = broadcastSelectedClientId;
    const data = await apiPost('/support/broadcast/status', { client_id: clientId, is_sent: !!isSent });
    const client = broadcastClients.find(c => c.client_id === clientId);
    if (!data) {
        updateBroadcastStatusUI(!!(client && client.is_sent));
        return;
    }
    if (client) {
        client.is_sent = !!data.is_sent;
        client.sent_at = data.sent_at;
    }
    updateBroadcastProgress();
    updateBroadcastListItem(clientId);
    updateBroadcastStatusUI(!!data.is_sent);
    if (data.is_sent) {
        // Пауза между сообщениями: WhatsApp блокирует аккаунт за частую рассылку.
        startBroadcastCooldown();
        showToast('Отмечено: отправлено. Следующее сообщение через ' + BROADCAST_COOLDOWN_SECONDS + ' секунд');
    } else {
        showToast('Возвращено в «Не отправлено»');
    }
}

function insertBroadcastText() {
    const input = document.getElementById('chat-input');
    if (!input) return;
    if (!broadcastText) {
        showToast('Сначала сохраните текст рассылки', 'error');
        return;
    }
    const current = input.value.replace(/\s+$/, '');
    input.value = current ? current + '\n' + broadcastText : broadcastText;
    broadcastTextInserted = true;
    input.focus();
    showToast('Текст рассылки вставлен в поле сообщения');
}

function broadcastCooldownLeft() {
    return Math.max(0, Math.ceil((broadcastCooldownUntil - Date.now()) / 1000));
}

function startBroadcastCooldown() {
    broadcastCooldownUntil = Date.now() + BROADCAST_COOLDOWN_SECONDS * 1000;
    try { localStorage.setItem('broadcastCooldownUntil', String(broadcastCooldownUntil)); } catch (e) { /* не критично */ }
    updateBroadcastCooldownUI();
}

function updateBroadcastCooldownUI() {
    const left = broadcastCooldownLeft();
    const chip = document.getElementById('broadcast-cooldown');
    if (chip) {
        chip.classList.toggle('hidden', left <= 0);
        chip.textContent = left > 0 ? '⏳ Следующее сообщение через ' + left + ' с' : '';
    }
    const openButton = document.getElementById('broadcast-wa-open');
    if (openButton) {
        if (left > 0) {
            openButton.disabled = true;
            openButton.textContent = 'Подождите ' + left + ' с';
        } else {
            openButton.disabled = !broadcastWhatsappNumber;
            openButton.textContent = 'Открыть WhatsApp';
        }
    }
    if (left > 0 && !broadcastCooldownTimer) {
        broadcastCooldownTimer = setInterval(() => {
            if (broadcastCooldownLeft() <= 0) {
                clearInterval(broadcastCooldownTimer);
                broadcastCooldownTimer = null;
                try { localStorage.removeItem('broadcastCooldownUntil'); } catch (e) { /* не критично */ }
            }
            updateBroadcastCooldownUI();
        }, 1000);
    }
}

function openWhatsAppChat() {
    const waitLeft = broadcastCooldownLeft();
    if (waitLeft > 0) {
        showToast('Подождите ' + waitLeft + ' с — пауза защищает аккаунт WhatsApp от блокировки', 'error');
        return;
    }
    if (!broadcastWhatsappNumber) {
        showToast('У клиента нет корректного номера телефона', 'error');
        return;
    }
    if (!broadcastText) {
        showToast('Сначала сохраните текст рассылки', 'error');
        return;
    }
    const url = 'https://wa.me/' + broadcastWhatsappNumber + '?text=' + encodeURIComponent(broadcastText);
    window.open(url, '_blank', 'noopener');
}

async function resetBroadcastStatuses() {
    if (!confirm('Сбросить статусы рассылки?\n\nВсе клиенты вернутся в «Не отправлено». Переписка и сообщения не изменятся.')) return;
    const data = await apiPost('/support/broadcast/reset', {});
    if (!data) return;
    broadcastClients.forEach(c => { c.is_sent = false; c.sent_at = null; });
    updateBroadcastProgress();
    renderBroadcastList();
    rememberBroadcastList();
    updateBroadcastStatusUI(false);
    showToast('Статусы сброшены: ' + (data.reset || 0));
}


// --- Clients ---
async function toggleClientHistory(clientId) {
    try {
        // Получаем данные клиента
        const clients = await apiGet('/clients');
        const client = clients.find(c => c.id === clientId);
        if (!client) {
            showToast('Клиент не найден', 'error');
            return;
        }
        // Получаем историю клиента
        const history = await apiGet(`/clients/${clientId}/history`);
        
        if (!history || history.length === 0) {
            document.getElementById('modal-title').textContent = `📜 История: ${client.name}`;
            document.getElementById('modal-body').innerHTML = `
                <p style="color:var(--text-secondary);text-align:center;padding:40px 20px">
                    История пуста — нет событий
                </p>
            `;
            document.getElementById('modal-save-btn').style.display = 'none';
            document.getElementById('app-modal').classList.remove('hidden');
            return;
        }

        // Группируем события по типам для лучшей визуализации
        const eventTypeLabels = {
            booking: 'Записи',
            certificate: 'Сертификаты',
            audit: 'События'
        };

        // Формируем HTML с событиями
        const eventsHtml = history.map(ev => {
            let iconColor = 'var(--primary)';
            if (ev.status === 'completed') iconColor = 'var(--success)';
            if (ev.status === 'cancelled' || ev.status === 'no_show') iconColor = 'var(--danger)';
            
            return `
                <div class="client-history-event" style="padding:14px;margin-bottom:10px;border-left:3px solid ${iconColor};background:white;border-radius:0 8px 8px 0;box-shadow:0 1px 3px rgba(0,0,0,0.04)">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:6px">
                        <div style="display:flex;align-items:center;gap:8px;flex:1;min-width:0">
                            <span style="font-size:20px;flex-shrink:0">${escapeHtml(ev.icon)}</span>
                            <strong style="font-size:14px;word-break:break-word">${escapeHtml(ev.title)}</strong>
                        </div>
                        <span style="color:var(--text-secondary);font-size:11px;white-space:nowrap;flex-shrink:0">
                            ${new Date(ev.date).toLocaleString('ru-RU', {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})}
                        </span>
                    </div>
                    <p style="margin:0 0 0 32px;font-size:13px;color:var(--text-secondary);word-break:break-word">
                        ${escapeHtml(ev.description)}
                    </p>
                </div>
            `;
        }).join('');

        // Статистика
        const stats = {
            total: history.length,
            bookings: history.filter(e => e.type === 'booking').length,
            certificates: history.filter(e => e.type === 'certificate').length,
            completed: history.filter(e => e.status === 'completed').length,
        };

        document.getElementById('modal-title').textContent = `📜 История: ${client.name}`;
        document.getElementById('modal-body').innerHTML = `
            <div style="margin-bottom:16px;padding:12px;background:var(--bg);border-radius:8px;display:flex;gap:16px;flex-wrap:wrap;font-size:13px">
                <div><strong>Всего событий:</strong> ${stats.total}</div>
                <div><strong>Записей:</strong> ${stats.bookings}</div>
                ${stats.certificates > 0 ? `<div><strong>Сертификатов:</strong> ${stats.certificates}</div>` : ''}
                ${stats.completed > 0 ? `<div><strong>Завершено:</strong> ${stats.completed}</div>` : ''}
            </div>
            <div style="max-height:60vh;overflow-y:auto;-webkit-overflow-scrolling:touch">
                ${eventsHtml}
            </div>
        `;
        document.getElementById('modal-save-btn').style.display = 'none';
        document.getElementById('app-modal').classList.remove('hidden');

    } catch (e) {
        showToast(e.message || 'Ошибка загрузки истории', 'error');
    }
}

let _clientsData = [];
let _selectedClientId = null;

async function loadClients() {
    const data = await apiGet('/clients');
    if (!data) return;
    _clientsData = data;
    _renderClientsList(data);
}

function _renderClientsList(data) {
    const list = document.getElementById('clients-list');
    if (!data.length) {
        list.innerHTML = '<p style="color:var(--text-secondary);padding:16px">Нет клиентов</p>';
        return;
    }
    list.innerHTML = data.map(c => `
        <div class="client-list-item ${_selectedClientId === c.id ? 'active' : ''}" onclick="selectClient(${c.id})">
            <div class="client-list-avatar">${escapeHtml(c.name.charAt(0).toUpperCase())}</div>
            <div class="client-list-info">
                <div class="client-list-name">${escapeHtml(c.name)}</div>
                <div class="client-list-phone">${escapeHtml(c.phone || '—')}</div>
            </div>
            ${visitCountBadge(c.completed_visits)}
        </div>
    `).join('');
}

function filterClients() {
    const q = document.getElementById('client-search').value.toLowerCase();
    const filtered = _clientsData.filter(c => c.name.toLowerCase().includes(q) || (c.phone && c.phone.includes(q)));
    _renderClientsList(filtered);
}

async function selectClient(clientId) {
    _selectedClientId = clientId;
    const client = _clientsData.find(c => c.id === clientId);
    if (!client) return;
    // Older data may contain accidental repeated assignments of the same
    // issued package. Show one package badge; new assignments are blocked by
    // the server and therefore cannot create such duplicates.
    const displayedPackages = Array.from(new Map(
        (client.packages || []).map(pkg => [pkg.package_id || pkg.id, pkg])
    ).values());

    document.getElementById('client-empty').classList.add('hidden');
    const card = document.getElementById('client-card');
    card.classList.remove('hidden');

    card.innerHTML = `
        <div class="client-mini-header">
            <div class="client-mini-avatar">${escapeHtml(client.name.charAt(0).toUpperCase())}</div>
            <div>
                <h3>${escapeHtml(client.name)}${visitCountBadge(client.completed_visits)}</h3>
                <p style="color:var(--text-secondary);font-size:13px;margin:0">${escapeHtml(client.phone || '—')}</p>
            </div>
        </div>
        <div class="client-mini-details">
            ${client.telegram_id ? `<div class="client-mini-row"><span class="client-mini-label">Telegram:</span><span>${escapeHtml(client.telegram_id)}</span></div>` : ''}
            <div class="client-mini-row"><span class="client-mini-label">Реферал:</span><span><strong>${escapeHtml(client.referral_code)}</strong> ${client.referral_discount_available ? '🎁' : ''}</span></div>
            <div class="client-mini-row"><span class="client-mini-label">Записей:</span><span><strong>${client.bookings_count}</strong></span></div>
            ${client.certificates && client.certificates.length > 0 ? `
                <div class="client-mini-row"><span class="client-mini-label">Сертификаты:</span><span>${client.certificates.map(cert =>
                    `<span class="badge ${cert.is_used ? 'badge-secondary' : 'badge-success'}" style="margin:2px">${escapeHtml(cert.code)} (${cert.nominal}₸)</span>`
                ).join('')}</span></div>
            ` : ''}
            ${displayedPackages.length > 0 ? `
                <div class="client-mini-row"><span class="client-mini-label">Пакеты:</span><span>${displayedPackages.map(pkg =>
                    `<span class="badge badge-info" style="margin:2px">${escapeHtml(pkg.name)} (${pkg.remaining_sessions}/${pkg.sessions_count})</span>`
                ).join('')}</span></div>
            ` : ''}
            <div class="client-mini-row" style="color:var(--text-secondary);font-size:12px"><span class="client-mini-label">Создан:</span><span>${new Date(client.created_at).toLocaleString('ru-RU')}</span></div>
        </div>
        <div class="client-mini-actions">
            <button class="btn btn-outline btn-sm" onclick="toggleClientHistory(${client.id})">📜 История</button>
            ${client.telegram_id
                ? `<button class="btn btn-primary btn-sm" onclick="openClientChat(${client.id})" title="Написать в клиентский Telegram-бот">💬 Написать <span style="font-size:10px">TG</span></button>`
                : `<button class="btn btn-outline btn-sm" onclick="showToast('У клиента нет Telegram-профиля: свяжитесь с ним по телефону или в WhatsApp', 'error')" title="Telegram-профиль не подключён">✉️ Связаться</button>`}
            <button class="btn btn-outline btn-sm" onclick="editClient(${client.id})">✏️ Редактировать</button>
            <button class="btn btn-danger btn-sm" onclick="deleteClient(${client.id})">🗑️ Удалить</button>
        </div>
    `;

    // Re-render list to show active state
    _renderClientsList(_clientsData.filter(c => {
        const q = document.getElementById('client-search').value.toLowerCase();
        return c.name.toLowerCase().includes(q) || (c.phone && c.phone.includes(q));
    }));
}

function showClientForm() {
    document.getElementById('client-name').value = '';
    document.getElementById('client-phone').value = '';
    document.getElementById('client-referral').value = '';
    document.getElementById('client-password').value = '';
    const form = document.getElementById('client-form');
    form.classList.remove('hidden');
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function hideClientForm() {
    document.getElementById('client-form').classList.add('hidden');
}

async function saveClient() {
    const name = document.getElementById('client-name').value.trim();
    const phone = document.getElementById('client-phone').value.trim();
    const referral = document.getElementById('client-referral').value.trim();
    const password = document.getElementById('client-password').value.trim();
    
    if (!password) {
        showToast('Введите пароль для клиента', 'error');
        return;
    }
    if (!isValidClientPassword(password)) {
        showToast('Пароль: минимум 6 символов, латинские буквы, цифры и символы без пробелов', 'error');
        return;
    }
    
    try {
        await apiPost('/clients', {
            name,
            phone: phone || null,
            referral_code: referral || null,
            password,
        });
        showToast('Клиент добавлен');
        hideClientForm();
        loadClients();
    } catch (e) {
        showToast(e.message, 'error');
    }
}

async function editClient(id) {
    try {
        const clients = await apiGet('/clients');
        const client = clients.find(c => c.id === id);
        if (!client) {
            showToast('Клиент не найден', 'error');
            return;
        }
        // Packages are loaded here (not in the history dialog) because the
        // editor needs them to render its selector.
        const packages = await apiGet('/packages') || [];
        const assignedPackages = client.packages || [];
        const activatedCertificates = client.certificates || [];
        const assignedPackagesHtml = assignedPackages.length
            ? assignedPackages.map(p => `<div style="padding:8px 10px;margin-top:5px;background:var(--success-bg);color:var(--success);border-radius:6px;font-size:13px">✓ ${escapeHtml(p.name)}${p.code ? ` · ${escapeHtml(p.code)}` : ''} · осталось занятий: ${p.remaining_sessions}${p.remaining_bonus_exams ? ` · экзамен: ${p.remaining_bonus_exams}` : ''}</div>`).join('')
            : '<small style="color:var(--text-secondary)">Нет ранее назначенных пакетов.</small>';
        const certificatesHtml = activatedCertificates.length
            ? activatedCertificates.map(c => `<div style="padding:8px 10px;margin-top:5px;background:var(--success-bg);color:var(--success);border-radius:6px;font-size:13px">✓ ${escapeHtml(c.code)} · остаток: ${c.remaining} ₸${c.is_used ? ' · использован' : ''}</div>`).join('')
            : '<small style="color:var(--text-secondary)">Нет активированных сертификатов.</small>';

        document.getElementById('modal-title').textContent = 'Редактировать клиента';
        document.getElementById('modal-body').innerHTML = `
            <div class="form-group">
                <label>Имя</label>
                <input type="text" id="edit-client-name" value="${escapeHtml(client.name)}">
            </div>
            <div class="form-group">
                <label>Телефон</label>
                <input type="text" id="edit-client-phone" value="${escapeHtml(client.phone || '')}">
            </div>
            <div class="form-group">
                <label>Назначить новый пароль</label>
                <input type="password" id="edit-client-password" autocomplete="new-password" placeholder="Оставьте пустым, чтобы не менять">
                <small style="color:var(--text-secondary);font-size:12px;margin-top:4px;display:block">Текущий пароль не отображается. Новый пароль перезапишет его после сохранения.</small>
            </div>
            <div class="form-group">
                <label>Реферальный код</label>
                <input type="text" id="edit-client-referral" value="${escapeHtml(client.referral_code || '')}">
            </div>
            <div class="form-group">
                <label>Уже назначенные пакеты</label>
                ${assignedPackagesHtml}
            </div>
            <div class="form-group">
                <label>Выдать новый пакет</label>
                <select id="edit-client-package"><option value="">Не назначать</option>${packages.filter(p => p.is_available).map(p => `<option value="${p.id}">${escapeHtml(p.name)} · ${p.code || 'без кода'} · ${p.price.toLocaleString()} ₸</option>`).join('')}</select>
                <small style="color:var(--text-secondary);font-size:12px;margin-top:4px;display:block">Выданный пакет исчезает из списка и не может быть назначен повторно.</small>
            </div>
            <div class="form-group">
                <label>Уже активированные сертификаты</label>
                ${certificatesHtml}
            </div>
            <div class="form-group">
                <label>Активировать сертификат</label>
                <input type="text" id="edit-client-certificate" placeholder="Введите код сертификата для активации">
                <small style="color:var(--text-secondary);font-size:12px;margin-top:4px;display:block">Код будет активирован для клиента сразу после сохранения — подтверждение не требуется.</small>
            </div>
        `;
        document.getElementById('modal-save-btn').style.display = 'block';
        document.getElementById('modal-save-btn').onclick = async () => {
            const name = document.getElementById('edit-client-name').value.trim();
            const phone = document.getElementById('edit-client-phone').value.trim();
            const referral = document.getElementById('edit-client-referral').value.trim();
            const password = document.getElementById('edit-client-password').value;

            if (!name) {
                showToast('Введите имя', 'error');
                return;
            }
            if (password && !isValidClientPassword(password)) {
                showToast('Пароль: минимум 6 символов, латинские буквы, цифры и символы без пробелов', 'error');
                return;
            }

            try {
                await apiPut(`/clients/${id}`, {
                    name,
                    phone,
                    referral_code: referral,
                    ...(password ? { password } : {}),
                });
                const packageId = document.getElementById('edit-client-package').value;
                if (packageId) await apiPost('/clients/assign-package', { client_id: id, package_id: Number(packageId) });
                const certificateCode = document.getElementById('edit-client-certificate').value.trim();
                if (certificateCode) {
                    await apiPost('/clients/activate-certificate', {
                        client_id: id,
                        certificate_code: certificateCode,
                    });
                }
                showToast(packageId || certificateCode ? 'Клиент обновлён, пакет/сертификат применён' : 'Клиент обновлён');
                closeModal();
                loadClients();
            } catch (e) {
                showToast(e.message, 'error');
            }
        };
        document.getElementById('app-modal').classList.remove('hidden');
    } catch (e) {
        showToast(e.message, 'error');
    }
}

async function deleteClient(id) {
    const name = _clientsData.find(client => client.id === id)?.name || 'этого клиента';
    if (!confirm(`Удалить клиента "${name}"?\n\nБудут безвозвратно удалены его записи, переписка поддержки, сертификаты, пакеты и доступ к APK. События, ограничения и реферальные связи сохранятся. Это действие нельзя отменить.`)) {
        return;
    }
    
    try {
        await apiDelete(`/clients/${id}`);
        showToast('Клиент удалён');
        loadClients();
    } catch (e) {
        showToast(e.message, 'error');
    }
}

async function viewClientBookings(clientId) {
    try {
        const bookings = await apiGet(`/clients/${clientId}/bookings`);
        if (!bookings) return;
        
        if (bookings.length === 0) {
            showToast('У клиента нет записей', 'error');
            return;
        }
        
        const html = `
            <div class="table-wrapper">
                <table>
                    <thead>
                        <tr>
                            <th>Дата</th>
                            <th>Время</th>
                            <th>Услуга</th>
                            <th>Инструктор</th>
                            <th>Статус</th>
                            <th>Цена</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${bookings.map(b => `
                            <tr>
                                <td>${b.booking_date}</td>
                                <td>${b.start_time?.slice(0,5)}</td>
                                <td>${b.service_type === 'training' ? 'Урок' : 'Экзамен'}</td>
                                <td>${b.instructor_name || '—'}</td>
                                <td>${statusBadge(b.status)}</td>
                                <td><strong>${b.price}₸</strong></td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        `;
        
        document.getElementById('modal-title').textContent = 'История записей клиента';
        document.getElementById('modal-body').innerHTML = html;
        document.getElementById('modal-save-btn').style.display = 'none';
        document.getElementById('app-modal').classList.remove('hidden');
    } catch (e) {
        showToast(e.message, 'error');
    }
}

function closeModal() {
    document.getElementById('app-modal').classList.add('hidden');
    document.getElementById('modal-save-btn').style.display = 'block';
}

// --- Page init ---
document.addEventListener('DOMContentLoaded', async () => {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch(() => {
            // The application still works online if a host blocks workers.
        });
    }
    // Проверяем активную сессию
    try {
        const res = await fetchWithTimeout(`${API}/check-session`, {
            credentials: 'include',
            cache: 'no-store',
        });
        const data = res.ok ? await res.json().catch(() => null) : null;
        if (res.ok && data?.ok === true) {
            // Сессия активна - показываем дашборд
            showDashboard();
        } else if (res.status !== 401 && await restoreOfflineDashboard()) {
            // A reachable but temporarily unhealthy server must not discard a
            // previously authenticated local working copy.
        } else {
            // Сессия не активна - показываем логин
            showLogin();
        }
    } catch {
        if (!await restoreOfflineDashboard()) showLogin();
    }
});

// --- Manual Bookings ---
// State from the working pre-redesign form. Without these declarations the
// module throws ReferenceError as soon as the manual form is opened.
let manualBookingInstructors = [];
let manualClientSuggestions = [];
let manualClientSearchTimer = null;
let slotsLoadRequestId = 0;

function getManualInstructorSelection() {
    const value = document.getElementById('mb-instructor')?.value || 'auto:any';
    const match = /^manual:(\d+)$/.exec(value);
    if (match) {
        return { instructorId: Number(match[1]), instructorGender: 'any' };
    }
    return {
        instructorId: null,
        instructorGender: value === 'auto:male' ? 'male' : value === 'auto:female' ? 'female' : 'any',
    };
}

async function showManualBookingForm() {
    document.getElementById('manual-booking-form').classList.remove('hidden');
    // Загружаем инструкторов
    try {
        const instructors = await apiGet('/instructors');
        if (!Array.isArray(instructors)) {
            throw new Error('Сервер вернул некорректный список инструкторов');
        }
        manualBookingInstructors = instructors;
        const select = document.getElementById('mb-instructor');
        const activeInstructors = manualBookingInstructors
            // Старые и импортированные записи могли не иметь is_active. В таком
            // случае инструктор считается активным; исключаем только явно выключенных.
            .filter(i => i.is_active !== false);
        select.innerHTML = [
            '<option value="auto:any">Автоматически подобрать — не важно</option>',
            '<option value="auto:male">Автоматически подобрать мужчину</option>',
            '<option value="auto:female">Автоматически подобрать женщину</option>',
            '<optgroup label="Конкретный инструктор">',
            ...activeInstructors.map(i => `
                <option value="manual:${i.id}" data-transmission="${escapeHtml(i.transmission || '')}">${escapeHtml(i.name)}</option>
            `),
            '</optgroup>',
        ].join('');
        select.onchange = () => {
            updateManualTransmissionFromInstructor();
            loadSlots();
        };
        updateManualTransmissionFromInstructor();
    } catch (e) {
        showToast(e.message || 'Не удалось загрузить список инструкторов', 'error');
        return;
    }
    
    const dateInput = document.getElementById('mb-date');
    try {
        // The server calculates this in the Pavlodar timezone and shifts the
        // range only after the working day ends.
        const window = await apiGet('/booking-window');
        dateInput.setAttribute('min', window.min_date);
        dateInput.setAttribute('max', window.max_date);
        dateInput.value = window.min_date;
    } catch (e) {
        showToast(e.message || 'Не удалось получить доступный период записи', 'error');
        return;
    }
    
    // Даём браузеру применить установленную дату перед первым запросом.
    // Поэтому слоты выбранного по умолчанию дня показываются сразу при открытии.
    await new Promise(resolve => requestAnimationFrame(resolve));
    await loadSlots();
}

function hideManualBookingForm() {
    document.getElementById('manual-booking-form').classList.add('hidden');
}

function hideManualClientSuggestions() {
    document.getElementById('mb-client-suggestions')?.classList.add('hidden');
}

function selectManualClient(clientId) {
    const client = manualClientSuggestions.find(c => String(c.id) === String(clientId));
    if (!client) return;
    document.getElementById('mb-name').value = client.name || '';
    document.getElementById('mb-phone').value = client.phone || '';
    hideManualClientSuggestions();
}

function searchManualClients(source) {
    clearTimeout(manualClientSearchTimer);
    manualClientSearchTimer = setTimeout(async () => {
        const name = document.getElementById('mb-name').value.trim();
        const phone = document.getElementById('mb-phone').value.trim();
        const query = source === 'phone' ? phone : name;
        const box = document.getElementById('mb-client-suggestions');
        if (!box || query.length < 2) {
            hideManualClientSuggestions();
            return;
        }
        try {
            if (isAdminOffline) {
                const snapshot = await offlineRead('api-cache', 'offline-snapshot');
                const needle = query.toLowerCase();
                manualClientSuggestions = (snapshot?.clients || []).filter(c =>
                    String(c.name || '').toLowerCase().includes(needle) || String(c.phone || '').includes(query)
                ).slice(0, 10);
            } else {
                manualClientSuggestions = await apiGet(`/clients/search?q=${encodeURIComponent(query)}`);
            }
        } catch (_) {
            hideManualClientSuggestions();
            return;
        }
        if (!manualClientSuggestions || !manualClientSuggestions.length) {
            hideManualClientSuggestions();
            return;
        }
        box.innerHTML = manualClientSuggestions.map(c => `
            <button type="button" class="client-suggestion-item" onclick="selectManualClient(${c.id})">
                <strong>${escapeHtml(c.name)}${visitCountBadge(c.completed_visits)}</strong>
                <span>${escapeHtml(c.phone || 'телефон не указан')} · записей: ${c.bookings_count}</span>
            </button>
        `).join('');
        box.classList.remove('hidden');
    }, 250);
}

async function loadSlots() {
    const requestId = ++slotsLoadRequestId;
    const date = document.getElementById('mb-date').value;
    const service = document.getElementById('mb-service').value;
    const transmission = document.getElementById('mb-transmission').value;
    const { instructorId, instructorGender } = getManualInstructorSelection();
    
    if (!date) {
        document.getElementById('slots-panel').innerHTML = '<div class="slots-list"><p style="color:var(--text-secondary);text-align:center;padding:24px 0;font-size:13px">Выберите дату</p></div>';
        return;
    }
    
    // Формируем URL с параметрами
    let url = `/slots?booking_date=${date}&service_type=${service}&transmission=${transmission}`;
    if (instructorId) {
        url += `&instructor_id=${instructorId}`;
    } else if (instructorGender !== 'any') {
        url += `&instructor_gender=${instructorGender}`;
    }
    
    let data;
    if (isAdminOffline) {
        data = await buildOfflineSlots(date, service, transmission, instructorId, instructorGender);
    } else {
        try {
            data = await apiGet(url);
        } catch (error) {
            if (!isAdminOffline) throw error;
            data = await buildOfflineSlots(date, service, transmission, instructorId, instructorGender);
        }
    }
    // Если пока выполнялся запрос пользователь уже сменил дату, инструктора
    // или КПП, не даём старому ответу перерисовать актуальные слоты.
    if (requestId !== slotsLoadRequestId) return;

    if (!data || !data.slots || data.slots.length === 0) {
        document.getElementById('slots-panel').innerHTML = '<div class="slots-list"><p style="color:var(--text-secondary);text-align:center;padding:24px 0;font-size:13px">Нет доступных слотов на эту дату</p></div>';
        return;
    }
    
    const panel = document.getElementById('slots-panel');
    
    // Заголовок: показываем для какого инструктора отображаются слоты
    let header = '';
    if (instructorId) {
        const instructorSelect = document.getElementById('mb-instructor');
        const instructorName = instructorSelect.options[instructorSelect.selectedIndex].text;
        header = `<p style="font-size:12px;color:var(--text-secondary);margin-bottom:12px;text-align:center">📋 Слоты для: <strong>${instructorName}</strong></p>`;
    }
    
    panel.innerHTML = header + '<div class="slots-list">' + data.slots.map(slot => {
        const hasBookings = slot.bookings && slot.bookings.length > 0;
        const status = slot.is_free ? 'free' : 'busy';
        const occupiedCount = Number(slot.booked_count || slot.bookings.length || 0);
        const statusText = slot.is_free
            ? (occupiedCount ? `Есть место · занято ${occupiedCount}/${slot.capacity || 6}` : `Свободно · 0/${slot.capacity || 6}`)
            : (hasBookings ? `Занято · ${slot.booked_count || slot.bookings.length}/${slot.capacity || 6}` : 'Недоступно');
        
        // Формируем информацию о занятости
        let info = '';
        if (slot.bookings.length > 0) {
            if (instructorId) {
                // Если инструктор выбран, показываем только клиента
                info = slot.bookings.map(b => `Клиент: ${b.client}`).join(', ');
            } else {
                // Если инструктор не выбран, показываем клиента и инструктора
                info = slot.bookings.map(b => `${b.client} → ${b.instructor}`).join(', ');
            }
        }
        
        return `
            <div class="slot-item slot-${status}" ${slot.is_free ? `onclick="selectSlot('${slot.time}', ${isAdminOffline ? (slot.recommended_instructor_id || 'null') : 'null'})"` : ''}>
                <div class="slot-header">
                    <span class="slot-time">${slot.time} — ${slot.end_time}</span>
                    <span class="slot-dot"></span>
                </div>
                <span class="slot-status">${statusText}</span>
                ${info ? `<span class="slot-info">${info}</span>` : ''}
                ${!instructorId && slot.available_instructors_count ? `<span class="slot-info">Подходит инструкторов: ${slot.available_instructors_count}</span>` : ''}
            </div>
        `;
    }).join('') + '</div>';
}

function handleServiceChange() {
    const service = document.getElementById('mb-service').value;
    const locationSelect = document.getElementById('mb-location');
    const transmissionSelect = document.getElementById('mb-transmission');
    
    if (service === 'exam') {
        locationSelect.innerHTML = `<option value="${LOCATION_FULL}">${LOCATION_SHORT} (3500₸)</option>`;
        locationSelect.disabled = true;
        transmissionSelect.value = 'automatic';
        transmissionSelect.disabled = true;
    } else {
        locationSelect.innerHTML = `<option value="${LOCATION_FULL}">${LOCATION_SHORT} (7000₸)</option>`;
        locationSelect.disabled = true;
        transmissionSelect.disabled = false;
    }
    updateManualTransmissionFromInstructor();
    
    loadSlots();
}

function updateManualTransmissionFromInstructor() {
    const instructorSelect = document.getElementById('mb-instructor');
    const transmissionSelect = document.getElementById('mb-transmission');
    if (!instructorSelect || !transmissionSelect) return;
    if (document.getElementById('mb-service').value === 'exam') {
        transmissionSelect.value = 'automatic';
        return;
    }
    const { instructorId } = getManualInstructorSelection();
    if (!instructorId || !manualBookingInstructors.length) {
        transmissionSelect.disabled = false;
        return;
    }
    const instructor = manualBookingInstructors.find(i => String(i.id) === String(instructorId));
    const selectedOption = instructorSelect.options[instructorSelect.selectedIndex];
    const instructorTransmission = String(
        selectedOption?.dataset?.transmission || instructor?.transmission || ''
    ).toLowerCase();
    if (instructorTransmission.includes('automatic') || instructorTransmission.includes('автомат') || instructorTransmission.includes('акпп') || instructorTransmission === 'auto') {
        transmissionSelect.value = 'automatic';
    } else if (instructorTransmission.includes('manual') || instructorTransmission.includes('механ') || instructorTransmission.includes('мкпп')) {
        transmissionSelect.value = 'manual';
    } else {
        transmissionSelect.disabled = false;
    }
}

function selectSlot(time, recommendedInstructorId = null) {
    document.querySelectorAll('.slot-item').forEach(el => el.classList.remove('slot-selected'));
    const slotEl = document.querySelector(`.slot-item[onclick*="'${time}'"]`);
    if (slotEl) slotEl.classList.add('slot-selected');
    document.getElementById('mb-time').value = time;
    // Recommended instructor remains an automatic assignment.  Never replace
    // the selected automatic preference with a concrete name here, otherwise
    // an offline booking would be recorded as an explicit client choice.
}

async function saveManualBooking() {
    const name = document.getElementById('mb-name').value.trim();
    const phone = document.getElementById('mb-phone').value.trim();
    const { instructorId, instructorGender } = getManualInstructorSelection();
    const service = document.getElementById('mb-service').value;
    const location = document.getElementById('mb-location').value;
    const transmission = document.getElementById('mb-transmission').value;
    const date = document.getElementById('mb-date').value;
    const time = document.getElementById('mb-time').value;
    
    if (!date || !time) {
        showToast('Выберите дату и время', 'error');
        return;
    }
    
    try {
        const result = await apiPost('/bookings/manual', {
            client_name: name,
            client_phone: phone || null,
            instructor_id: instructorId || null,
            instructor_gender: instructorGender,
            service_type: service,
            location: location,
            transmission: transmission,
            booking_date: date,
            start_time: time,
        });
        
        if (result && result.ok) {
            if (result.offline) {
                await addQueuedBookingToSnapshot({
                    client_name: name || phone || 'Клиент', client_phone: phone,
                    instructor_id: instructorId || null, instructor_gender: instructorGender, service_type: service,
                    instructor_name: manualBookingInstructors.find(i => String(i.id) === String(instructorId))?.name
                        || (instructorGender === 'male' ? 'Подбирается мужчина' : instructorGender === 'female' ? 'Подбирается женщина' : 'Назначается'),
                    transmission, booking_date: date, start_time: time,
                }, result.queued_operation_id, result.local_client_id);
            }
            showToast(result.offline ? 'Запись сохранена офлайн и будет синхронизирована автоматически' : 'Запись создана');
            hideManualBookingForm();
            // Сбрасываем форму
            document.getElementById('mb-name').value = '';
            document.getElementById('mb-phone').value = '';
            hideManualClientSuggestions();
            document.getElementById('mb-date').value = '';
            document.getElementById('mb-time').value = '09:00';
            document.getElementById('mb-location').value = LOCATION_FULL;
            document.getElementById('slots-panel').innerHTML = '<div class="slots-list"><p style="color:var(--text-secondary);text-align:center;padding:24px 0;font-size:13px">Выберите дату</p></div>';
            // Перезагружаем список записей
            loadBookings();
        } else {
            showToast('Ошибка при создании записи', 'error');
        }
    } catch (e) {
        showToast(e.message || 'Ошибка при создании записи', 'error');
    }
}

async function addQueuedBookingToSnapshot(booking, operationId, localClientId) {
    const snapshot = await offlineRead('api-cache', 'offline-snapshot');
    if (!snapshot) return;
    const instructor = snapshot.instructors?.find(i => String(i.id) === String(booking.instructor_id));
    const localBooking = {
        id: `offline-${operationId}`, source: 'offline', client_name: booking.client_name,
        client_phone: booking.client_phone, instructor_name: booking.instructor_name || instructor?.name || 'Назначается',
        client_id: localClientId, instructor_id: booking.instructor_id, service_type: booking.service_type,
        transmission: booking.transmission, location: locationFull(booking.location), date: booking.booking_date,
        start_time: booking.start_time, end_time: formatMinutes(clampEndMinutes(minutesFromTime(booking.start_time), (
            booking.service_type === 'exam'
                ? (snapshot.slot_rules?.exam_duration_minutes || 20)
                : (snapshot.slot_rules?.training_duration_minutes || 60)
        ))),
        status: 'confirmed', price: booking.service_type === 'exam' ? 3500 : 7000,
    };
    snapshot.bookings.push(localBooking);
    await offlineStore('api-cache', 'offline-snapshot', snapshot);
    await offlineStore('api-cache', '/bookings', snapshot.bookings);
}


// --- Calendar for Days Off ---
let currentCalendarMonth = new Date().getMonth();
let currentCalendarYear = new Date().getFullYear();

function renderCalendar() {
    const monthNames = [
        'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
        'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'
    ];
    
    const grid = document.getElementById('calendar-days-grid');
    const title = document.getElementById('calendar-title');
    
    if (!grid || !title) return;
    
    grid.innerHTML = '';
    title.textContent = `${monthNames[currentCalendarMonth]} ${currentCalendarYear}`;
    
    // Количество дней в месяце
    const daysInMonth = new Date(currentCalendarYear, currentCalendarMonth + 1, 0).getDate();
    
    // Первый день месяца (0 = воскресенье, 1 = понедельник, ...)
    const firstDayOfMonth = new Date(currentCalendarYear, currentCalendarMonth, 1).getDay();
    
    // Конвертируем в понедельник = 0
    const firstDay = firstDayOfMonth === 0 ? 6 : firstDayOfMonth - 1;
    
    // Сегодня
    const today = new Date();
    const todayDay = today.getDate();
    const todayMonth = today.getMonth();
    const todayYear = today.getFullYear();
    
    // Добавляем пустые ячейки до первого дня
    for (let i = 0; i < firstDay; i++) {
        const emptyBtn = document.createElement('button');
        emptyBtn.type = 'button';
        emptyBtn.className = 'calendar-day-btn empty';
        emptyBtn.disabled = true;
        grid.appendChild(emptyBtn);
    }
    
    // Создаём кнопки для каждого дня
    for (let day = 1; day <= daysInMonth; day++) {
        const date = new Date(currentCalendarYear, currentCalendarMonth, day);
        const dateStr = formatDateISO(date);
        
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'calendar-day-btn';
        btn.textContent = day;
        
        // Сегодня
        if (day === todayDay && currentCalendarMonth === todayMonth && currentCalendarYear === todayYear) {
            btn.classList.add('today');
        }
        
        // Прошедшая дата
        const isPast = date < today && !(day === todayDay && currentCalendarMonth === todayMonth && currentCalendarYear === todayYear);
        if (isPast) {
            btn.classList.add('past');
            btn.disabled = true;
        }
        
        // Выходной день
        const schedule = instructorDailySchedules.get(dateStr);
        if (schedule?.is_day_off || (!schedule && selectedDaysOff.has(dateStr))) {
            btn.classList.add('day-off');
        }
        if (schedule && !schedule.is_day_off) {
            btn.classList.add('custom-schedule');
            btn.title = 'Особый график';
        }
        
        // Клик по дню
        if (!isPast) {
            // Selecting a day only opens its editor. The former redesign
            // accidentally toggled the day off on every click.
            btn.onclick = () => fillDailyScheduleForm(dateStr);
        }
        
        grid.appendChild(btn);
    }
    
    // Обновляем активную кнопку месяца
    document.querySelectorAll('.calendar-month-btn').forEach(btn => {
        btn.classList.remove('active');
        if (parseInt(btn.dataset.month) === currentCalendarMonth) {
            btn.classList.add('active');
        }
    });
}

function fillDailyScheduleForm(dateStr) {
    const schedule = instructorDailySchedules.get(dateStr);
    document.getElementById('daily-schedule-empty').classList.add('hidden');
    document.getElementById('daily-schedule-panel').classList.remove('hidden');
    document.getElementById('daily-schedule-date').value = dateStr;
    document.getElementById('daily-schedule-title').textContent = formatDisplayDate(dateStr);
    document.getElementById('daily-work-start').value = (schedule?.working_hours_start || '').slice(0, 5);
    document.getElementById('daily-work-end').value = (schedule?.working_hours_end || '').slice(0, 5);
    document.getElementById('daily-lunch-start').value = (schedule?.lunch_start || '').slice(0, 5);
    document.getElementById('daily-lunch-end').value = (schedule?.lunch_end || '').slice(0, 5);
    if (schedule?.is_day_off || (!schedule && selectedDaysOff.has(dateStr))) setDailyScheduleMode('off');
    else if (schedule) setDailyScheduleMode('custom');
    else setDailyScheduleMode('default');
}

function formatDisplayDate(dateStr) {
    const [year, month, day] = dateStr.split('-');
    return `${day}.${month}.${year}`;
}

function selectMonth(month) {
    currentCalendarMonth = month;
    renderCalendar();
}

// Инициализация кнопок выбора месяца и глобальных слушателей
document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.calendar-month-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            selectMonth(parseInt(btn.dataset.month));
        });
    });

    const globalSearch = document.getElementById('global-search-input');
    if (globalSearch) {
        globalSearch.addEventListener('input', (e) => {
            const val = e.target.value.trim();
            if (val.length > 0) {
                navigateTo('clients');
                const clientSearch = document.getElementById('client-search');
                if (clientSearch) {
                    clientSearch.value = val;
                    filterClients();
                }
            }
        });
    }

});

function toggleDayOff(dateStr) {
    if (selectedDaysOff.has(dateStr)) {
        selectedDaysOff.delete(dateStr);
        if (instructorDailySchedules.get(dateStr)?.is_day_off) instructorDailySchedules.delete(dateStr);
        setDailyScheduleMode('default');
    } else {
        selectedDaysOff.add(dateStr);
        instructorDailySchedules.set(dateStr, {schedule_date: dateStr, is_day_off: true});
        setDailyScheduleMode('off');
    }
    renderCalendar();
    fillDailyScheduleForm(dateStr);
}

function formatDateISO(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// Экспорт ВСЕХ функций в глобальный scope для Vite
window.exportFullBackup = exportFullBackup;
window.showRestoreBackupDialog = showRestoreBackupDialog;
window.handleRestoreFile = handleRestoreFile;
window.showInstructorForm = showInstructorForm;
window.hideInstructorForm = hideInstructorForm;
window.saveInstructor = saveInstructor;
window.saveDailySchedule = saveDailySchedule;
window.setDailyScheduleMode = setDailyScheduleMode;
window.clearDailyScheduleForm = clearDailyScheduleForm;
window.editInstructor = editInstructor;
window.toggleInstructorActive = toggleInstructorActive;
window.deleteInstructor = deleteInstructor;
window.addVehicle = addVehicle;
window.editVehicle = editVehicle;
window.saveVehicle = saveVehicle;
window.deleteVehicle = deleteVehicle;
window.toggleVehicleRepair = toggleVehicleRepair;
window.showInstructorWeek = showInstructorWeek;
window.closeInstructorWeekPanel = closeInstructorWeekPanel;
window.showClientForm = showClientForm;
window.hideClientForm = hideClientForm;
window.saveClient = saveClient;
window.editClient = editClient;
window.deleteClient = deleteClient;
window.toggleClientHistory = toggleClientHistory;
window.selectClient = selectClient;
window.filterClients = filterClients;
window.showManualBookingForm = showManualBookingForm;
window.hideManualBookingForm = hideManualBookingForm;
window.saveManualBooking = saveManualBooking;
window.searchManualClients = searchManualClients;
window.selectManualClient = selectManualClient;
window.loadSlots = loadSlots;
window.selectSlot = selectSlot;
window.createFaq = createFaq;
window.editFaq = editFaq;
window.deleteFaq = deleteFaq;
window.deleteDialog = deleteDialog;
window.navigateTo = navigateTo;
window.exportBookings = exportBookings;
window.downloadCompletedDailyReport = downloadCompletedDailyReport;
window.exportClients = exportClients;
window.loadArchive = loadArchive;
window.loadArchivedAudit = loadArchivedAudit;
window.loadArchivedEvents = loadArchivedEvents;
window.setRevenuePeriod = setRevenuePeriod;
window.loadBookings = loadBookings;
window.changeBookingPage = changeBookingPage;
window.applyBookingFilters = applyBookingFilters;
window.deleteBooking = deleteBooking;
window.purgeCancelledBooking = purgeCancelledBooking;
window.purgeAllCancelledBookings = purgeAllCancelledBookings;
window.openClientChat = openClientChat;
window.editBooking = editBooking;
window.switchBookingTab = switchBookingTab;
window.toggleApplicationSound = toggleApplicationSound;
window.openOfflineIssues = openOfflineIssues;
window.createCertificate = createCertificate;
window.createPackage = createPackage;
window.deleteCertificate = deleteCertificate;
window.changePassword = changePassword;
window.saveExamSensorCapacity = saveExamSensorCapacity;
window.sendReply = sendReply;
window.closeSupportChat = closeSupportChat;
window.openDialog = openDialog;
window.switchSupportChannel = switchSupportChannel;
window.shiftDashboardMonth = shiftDashboardMonth;
window.setFinanceMode = setFinanceMode;
window.shiftFinancePeriod = shiftFinancePeriod;
window.applyFinanceRange = applyFinanceRange;
window.setInstructorLoadMode = setInstructorLoadMode;
window.applyInstructorLoadRange = applyInstructorLoadRange;
window.toggleBroadcastMode = toggleBroadcastMode;
window.saveBroadcastText = saveBroadcastText;
window.selectBroadcastClient = selectBroadcastClient;
window.setBroadcastStatus = setBroadcastStatus;
window.insertBroadcastText = insertBroadcastText;
window.openWhatsAppChat = openWhatsAppChat;
window.resetBroadcastStatuses = resetBroadcastStatuses;
window.closeModal = closeModal;
window.renderCalendar = renderCalendar;
window.selectMonth = selectMonth;
window.toggleDayOff = toggleDayOff;
window.applyCertificate = applyCertificate;
window.confirmCancellation = confirmCancellation;
window.rejectCancellation = rejectCancellation;
window.resolveRescheduleRequest = resolveRescheduleRequest;
window.handleServiceChange = handleServiceChange;
window.updateManualTransmissionFromInstructor = updateManualTransmissionFromInstructor;

// ==================== ПОДТВЕРЖДЕНИЕ / ОТКЛОНЕНИЕ ЗАЯВОК ====================

async function confirmBooking(bookingId) {
    if (!confirm('Подтвердить эту заявку?')) return;
    try {
        const data = await apiPost(`/bookings/${bookingId}/confirm`, { action: 'confirm' });
        if (data && data.ok) {
            showToast(`Заявка подтверждена! Номер: ${data.booking_number || '—'}`);
        } else {
            showToast('Не удалось подтвердить заявку');
        }
    } catch (e) {
        showToast('Ошибка при подтверждении заявки');
    } finally {
        // Всегда обновляем список, чтобы статус актуализировался без ручного обновления страницы
        loadBookings();
        pollNotificationCounts();
    }
}

async function rejectBooking(bookingId) {
    const rejectionReason = prompt('Причина отклонения для клиента (обязательно):');
    if (rejectionReason === null) return;
    if (!rejectionReason.trim()) {
        showToast('Укажите причину отклонения для клиента', 'error');
        return;
    }
    try {
        const data = await apiPost(`/bookings/${bookingId}/confirm`, {
            action: 'reject', rejection_reason: rejectionReason.trim(),
        });
        if (data && data.ok) {
            showToast('Заявка отклонена');
        } else {
            showToast('Не удалось отклонить заявку');
        }
    } catch (e) {
        showToast('Ошибка при отклонении заявки');
    } finally {
        // Всегда обновляем список, чтобы статус актуализировался без ручного обновления страницы
        loadBookings();
        pollNotificationCounts();
    }
}

async function copyBookingCard(bookingId) {
    const data = await apiGet(`/bookings/${bookingId}/card-text`);
    if (data && data.text) {
        try {
            await navigator.clipboard.writeText(data.text.replace(/<[^>]*>/g, ''));
            showToast('Карточка записи скопирована в буфер обмена');
        } catch (e) {
            prompt('Скопируйте текст:', data.text.replace(/<[^>]*>/g, ''));
        }
    }
}

async function copyBookingReminder(bookingId) {
    const data = await apiGet(`/bookings/${bookingId}/reminder-text`);
    if (data && data.text) {
        try {
            await navigator.clipboard.writeText(data.text);
            showToast('Текст напоминания скопирован в буфер обмена');
        } catch (e) {
            prompt('Скопируйте текст:', data.text);
        }
    }
}

async function copySlotText(bookingId) {
    const data = await apiGet(`/bookings/${bookingId}/copy-text`);
    if (data && data.text) {
        try {
            await navigator.clipboard.writeText(data.text);
            showToast('Текст скопирован в буфер обмена');
        } catch (e) {
            prompt('Скопируйте текст:', data.text);
        }
    }
}

// ==================== ЛИСТ ОЖИДАНИЯ ====================

async function loadWaitingList() {
    const data = await apiGet('/waiting-list');
    if (!data) return;
    // The API calculates cancelled-slot matches in the same response.  This
    // avoids one sequential request for every cancelled booking on tab open.
    const matchingIds = new Set((data.items || [])
        .filter(item => item.matches_cancelled_slot)
        .map(item => item.id));
    const hasWaitingAttention = (data.items || [])
        .some(item => item.requires_attention || item.matches_cancelled_slot);
    // A client who requested a future date needs a call as soon as that date
    // arrives, even when no cancelled slot triggered the usual matcher.
    (data.items || []).filter(item => item.requires_attention).forEach(item => matchingIds.add(item.id));
    if (hasWaitingAttention && currentBookingTab !== 'waiting-list') {
        waitingAttentionAcknowledged = false;
    }
    if (currentBookingTab !== 'waiting-list') updateWaitingAttention(hasWaitingAttention);
    const container = document.getElementById('waiting-list-container');
    if (!container) return;
    if (!data.items || !data.items.length) {
        container.innerHTML = '<p style="color:var(--text-secondary);text-align:center;padding:32px">Лист ожидания пуст</p>';
        return;
    }
    container.innerHTML = data.items.map(e => {
        const dateStr = e.desired_date ? e.desired_date : 'Любая дата';
        const timeStr = e.desired_time_start ? `${e.desired_time_start}${e.desired_time_end ? ' - ' + e.desired_time_end : ''}` : 'Любое время';
        const transStr = e.transmission ? (e.transmission === 'manual' ? 'МКПП' : e.transmission === 'automatic' ? 'АКПП' : e.transmission) : 'Любая КПП';
        const statusIcon = e.status === 'not_answered' ? '\ud83d\udcde\u274c ' : '';
        const instrName = e.instructor_name ? e.instructor_name : 'Любой инструктор';
        const genderStr = e.instructor_gender === 'male' ? 'Мужчина' : e.instructor_gender === 'female' ? 'Женщина' : 'Не важно';
        const sourceBadge = e.client_source === 'telegram' ? '<span class="badge badge-info" title="Telegram-бот">✈️ Telegram</span>' : e.client_source === 'mobile' ? '<span class="badge badge-primary" title="APK-приложение">📱 APK</span>' : '';
        const writeAction = e.client_source === 'telegram' && e.client_id
            ? `<button class="btn btn-primary btn-sm" onclick="event.stopPropagation();openClientChat(${e.client_id})">💬 Написать</button>`
            : `<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();writeWaitingClient(${e.id},'${escapeHtml(e.phone || '')}')">✉️ Связаться</button>`;
        const isOpen = openWaitingEntryId === e.id;
        const matchedStyle = matchingIds.has(e.id) ? 'border:2px solid #f59e0b;background:#fffbeb;box-shadow:0 0 0 3px rgba(245,158,11,.18)' : '';
        const matchedHint = e.requires_attention
            ? '<div style="color:#b45309;font-weight:700;margin:6px 0">🔔 Сегодня нужно связаться с клиентом</div>'
            : matchingIds.has(e.id) ? '<div style="color:#b45309;font-weight:700;margin:6px 0">🔔 Подходит к освободившемуся слоту</div>' : '';
        return `
        <div id="waiting-entry-${e.id}" class="mobile-card waiting-entry ${matchingIds.has(e.id) ? 'waiting-entry-match' : ''}" style="margin-bottom:8px;${matchedStyle}" onclick="toggleWaitingEntry(${e.id}, event)">
            <div class="mobile-card-header waiting-entry-summary">
                <div>
                    <div class="mobile-card-title">${statusIcon}${escapeHtml(e.name)}${e.client_id ? visitCountBadge(e.completed_visits) : ''}</div>
                    <div style="font-size:12px;color:var(--text-secondary)">${e.phone || '—'} · ${dateStr} · ${timeStr} · ${transStr}</div>
                </div>
                <div style="display:flex;align-items:center;gap:8px">${sourceBadge}<span class="badge badge-${e.status === 'waiting' ? 'primary' : 'secondary'}">${e.status === 'waiting' ? 'Ожидает' : e.status === 'not_answered' ? 'Не ответил' : e.status === 'refused' ? 'Отказался' : e.status}</span><span class="waiting-entry-arrow">${isOpen ? '⌃' : '⌄'}</span></div>
            </div>
            <div class="waiting-entry-details ${isOpen ? '' : 'hidden'}">
            <div class="mobile-card-row"><span class="mobile-card-label">Дата:</span><span class="mobile-card-value">${dateStr}</span></div>
            <div class="mobile-card-row"><span class="mobile-card-label">Время:</span><span class="mobile-card-value">${timeStr}</span></div>
            <div class="mobile-card-row"><span class="mobile-card-label">КПП:</span><span class="mobile-card-value">${transStr}</span></div>
            <div class="mobile-card-row"><span class="mobile-card-label">Инструктор:</span><span class="mobile-card-value">${escapeHtml(instrName)}</span></div>
            <div class="mobile-card-row"><span class="mobile-card-label">Пол инструктора:</span><span class="mobile-card-value">${genderStr}</span></div>
            ${matchedHint}
            ${e.notes ? `<div class="mobile-card-row"><span class="mobile-card-label">Заметки:</span><span class="mobile-card-value">${escapeHtml(e.notes)}</span></div>` : ''}
            <div style="display:flex;gap:4px;margin-top:8px;flex-wrap:wrap">
                <button class="btn btn-outline btn-sm" onclick="editWaitingEntry(${e.id})">\u270f\ufe0f Ред.</button>
                ${writeAction}
                <button class="btn btn-outline btn-sm" onclick="setWaitingStatus(${e.id},'not_answered')">\ud83d\udcde\u274c Не ответил</button>
                <button class="btn btn-outline btn-sm" onclick="setWaitingStatus(${e.id},'refused')">Отказался</button>
                <button class="btn btn-outline-danger btn-sm" onclick="deleteWaitingEntry(${e.id})">\ud83d\uddd1\ufe0f</button>
            </div>
            </div>
        </div>`;
    }).join('');
}

function toggleWaitingEntry(entryId, event) {
    if (event?.target?.closest('button')) return;
    const previousId = openWaitingEntryId;
    openWaitingEntryId = openWaitingEntryId === entryId ? null : entryId;
    // Do not fetch bookings/matches again merely to open a card. The old
    // implementation made one click wait for every cancelled-slot request.
    for (const card of document.querySelectorAll('.waiting-entry')) {
        const details = card.querySelector('.waiting-entry-details');
        const isCurrent = card.id === `waiting-entry-${openWaitingEntryId}`;
        details?.classList.toggle('hidden', !isCurrent);
        const arrow = card.querySelector('.waiting-entry-arrow');
        if (arrow) arrow.textContent = isCurrent ? '⌃' : '⌄';
    }
}

function updateWaitingAttention(hasMatches) {
    const tab = document.getElementById('tab-waiting-list');
    if (!tab) return;
    const pulse = Boolean(hasMatches) && !waitingAttentionAcknowledged && currentBookingTab !== 'waiting-list';
    tab.classList.toggle('waiting-tab-attention', pulse);
    tab.title = pulse ? 'Есть клиенты, которым требуется звонок или подходит свободный слот' : '';
}

async function refreshWaitingAttention() {
    const waiting = await apiGet('/waiting-list').catch(() => ({ items: [] }));
    if ((waiting?.items || []).some(item => item.requires_attention || item.matches_cancelled_slot)) {
        waitingAttentionAcknowledged = false;
        updateWaitingAttention(true);
        return;
    }
    updateWaitingAttention(false);
}

async function refreshConflictsAttention() {
    const data = await apiGet('/bookings/conflicts').catch(() => ({ groups: [] }));
    const count = data.groups?.length || 0;
    if (count > 0 && lastKnownConflictsCount === 0) {
        conflictsAttentionAcknowledged = false;
    }
    lastKnownConflictsCount = count;
    if (count > 0) {
        updateConflictsAttention(true);
    } else {
        updateConflictsAttention(false);
    }
}

async function setWaitingStatus(entryId, status) {
    await apiPut(`/waiting-list/${entryId}/status`, { action: status });
    loadWaitingList();
}

async function deleteWaitingEntry(entryId) {
    if (!confirm('Удалить из листа ожидания?')) return;
    await apiDelete(`/waiting-list/${entryId}`);
    loadWaitingList();
}

async function editWaitingEntry(entryId) {
    const data = await apiGet('/waiting-list');
    if (!data || !data.items) return;
    const entry = data.items.find(e => e.id === entryId);
    if (!entry) return;
    showWaitingEntryForm(entry);
}

function writeWaitingClient(entryId, phone) {
    if (!phone) {
        showToast('У клиента нет номера телефона', 'error');
        return;
    }
    navigateTo('support');
    setTimeout(() => {
        showToast(`Откройте диалог клиента с номером ${phone}; если это WhatsApp или звонок — свяжитесь по номеру.`);
    }, 500);
}

// ==================== CONFLICT RESOLUTION ====================

function updateConflictsAttention(hasConflicts) {
    const tab = document.getElementById('tab-conflicts');
    if (!tab) return;
    const pulse = Boolean(hasConflicts) && !conflictsAttentionAcknowledged && currentBookingTab !== 'conflicts';
    tab.classList.toggle('conflict-tab-attention', pulse);
    tab.title = pulse ? 'Есть конфликтные записи, требующие решения' : '';
}

async function checkPendingConflicts() {
    showToast('Проверяю офлайн-конфликты...');
    const result = await apiPost('/bookings/check-pending-conflicts', {});
    if (!result) return;
    if (result.duplicates_count > 0) {
        showToast(`⚠️ ${result.duplicates_count} возможных дублей отправлены на рассмотрение`, 'warning');
    }
    if (result.conflicts_count > 0) {
        showToast(`⚠️ ${result.conflicts_count} конфликтов найдено`, 'warning');
        updateConflictsAttention(true);
    } else {
        showToast('Конфликтов нет');
        updateConflictsAttention(false);
    }
    loadConflicts();
}

async function loadConflicts() {
    const container = document.getElementById('conflicts-container');
    if (!container) return;
    container.innerHTML = '<p style="color:#888">Загрузка...</p>';

    const data = await apiGet('/bookings/conflicts');
    const syncErrors = (await offlineOperations().catch(() => [])).filter(operation => operation.sync_error);
    const groups = data?.groups || [];
    if (!groups.length && !syncErrors.length) {
        container.innerHTML = '<div style="text-align:center;padding:40px;color:#888"><p style="font-size:16px">✅ Нет конфликтных записей</p><p style="font-size:13px;margin-top:8px">Все записи в порядке</p></div>';
        updateConflictsAttention(false);
        return;
    }

    if (groups.length) updateConflictsAttention(true);
    let html = syncErrors.map(operation => `
        <div class="conflict-group">
            <div class="conflict-group-header"><span>⚠️ Ошибка синхронизации</span></div>
            <div class="conflict-group-body"><div class="conflict-booking">
                <div class="conflict-booking-client">${escapeHtml(operation.path || 'Офлайн-операция')}</div>
                <div class="conflict-booking-reason">${escapeHtml(operation.sync_error)}</div>
                <div class="conflict-booking-details">Операция будет повторена автоматически после исправления причины на сервере.</div>
            </div></div>
        </div>
    `).join('');
    for (const group of groups) {
        const slot = group.slot;
        html += `<div class="conflict-group" data-slot="${slot.instructor_id}-${slot.date}-${slot.time}">`;
        html += `<div class="conflict-group-header"><span>📍 ${slot.instructor_name} — ${slot.date} в ${slot.time}</span><span style="font-size:12px;font-weight:400">${group.count} записей</span></div>`;
        html += `<div class="conflict-group-body">`;
        for (const b of group.bookings) {
            const isManual = b.source === 'manual' || b.source === 'admin' || b.source === 'admin_offline';
            const serviceLabel = b.service_type === 'training' ? 'Обучение' : 'Экзамен';
            const transLabel = b.transmission === 'manual' ? 'Механика' : 'Автомат';
            html += `<div class="conflict-booking unselected" id="conflict-booking-${b.id}" data-id="${b.id}">`;
            html += `<div class="conflict-booking-info">`;
            html += `<div class="conflict-booking-client">${escapeHtml(b.client_name)}${visitCountBadge(b.completed_visits)}${isManual ? '<span class="conflict-booking-manual">РУЧНАЯ</span>' : ''}</div>`;
            html += `<div class="conflict-booking-details">📞 ${escapeHtml(b.client_phone)} | 🚗 ${serviceLabel} (${transLabel}) | 📍 ${escapeHtml(locationShort(b.location))}</div>`;
            html += `<div class="conflict-booking-details">🕐 ${b.start_time}—${b.end_time} | Источник: ${b.source || '—'}</div>`;
            if (b.conflict_reason) {
                html += `<div class="conflict-booking-reason">💬 ${b.conflict_reason}</div>`;
            }
            html += `</div>`;
            html += `<div class="conflict-booking-actions">`;
            html += `<button class="btn btn-success btn-sm" onclick="resolveConflictBooking(${b.id}, 'confirm')" title="Подтвердить эту запись">✅ Подтвердить</button>`;
            html += `<button class="btn btn-outline-danger btn-sm" onclick="resolveConflictBooking(${b.id}, 'reject')" title="Отменить эту запись">❌ Отменить</button>`;
            html += `</div>`;
            html += `</div>`;
        }
        html += `</div></div>`;
    }
    container.innerHTML = html;
}

async function resolveConflictBooking(bookingId, action) {
    const actionLabel = action === 'confirm' ? 'подтвердить' : 'отменить';
    let rejectionReason = null;
    if (action === 'reject') {
        rejectionReason = prompt('Причина отклонения для клиента (обязательно):');
        if (rejectionReason === null) return;
        if (!rejectionReason.trim()) {
            showToast('Укажите причину отклонения для клиента', 'error');
            return;
        }
    }
    if (!confirm(`Вы уверены, что хотите ${actionLabel} эту запись?`)) return;

    try {
        const result = await apiPost(`/bookings/${bookingId}/confirm`, {
            action,
            ...(rejectionReason ? { rejection_reason: rejectionReason.trim() } : {}),
        });
        if (!result || !result.ok) {
            showToast('Ошибка при рассмотрении конфликта', 'error');
            return;
        }
        showToast(`Запись ${action === 'confirm' ? 'подтверждена' : 'отклонена'}`);
        loadConflicts();
    } catch (error) {
        showToast(error.message || 'Ошибка при рассмотрении конфликта', 'error');
    }
}

window.checkPendingConflicts = checkPendingConflicts;
window.resolveConflictBooking = resolveConflictBooking;
window.loadConflicts = loadConflicts;

window.confirmBooking = confirmBooking;
window.rejectBooking = rejectBooking;
window.copyBookingCard = copyBookingCard;
window.copyBookingReminder = copyBookingReminder;
window.copySlotText = copySlotText;
window.loadWaitingList = loadWaitingList;
window.toggleWaitingEntry = toggleWaitingEntry;
window.setWaitingStatus = setWaitingStatus;
window.deleteWaitingEntry = deleteWaitingEntry;
window.editWaitingEntry = editWaitingEntry;
window.writeWaitingClient = writeWaitingClient;
window.deletePackage = deletePackage;
window.addWaitingClient = addWaitingClient;
window.resolveCertificateRequest = resolveCertificateRequest;

async function addWaitingClient() {
    showWaitingEntryForm();
}

async function showWaitingEntryForm(entry = null) {
    const modal = document.getElementById('app-modal');
    const title = document.getElementById('modal-title');
    const body = document.getElementById('modal-body');
    const save = document.getElementById('modal-save-btn');
    let instructors = [];
    try { instructors = await apiGet('/instructors') || []; }
    catch (_) { showToast('Не удалось загрузить инструкторов: можно сохранить запись без выбора инструктора', 'error'); }
    const selectedInstructor = entry?.instructor_id || '';
    title.textContent = entry ? 'Редактировать клиента в листе ожидания' : 'Добавить клиента в лист ожидания';
    body.innerHTML = `
      <form id="waiting-entry-form" class="form-grid" onsubmit="return false">
        <div class="form-group"><label>Имя клиента *</label><input class="form-control" id="wl-name" value="${escapeHtml(entry?.name || '')}" required></div>
        <div class="form-group"><label>Телефон</label><input class="form-control" id="wl-phone" type="tel" value="${escapeHtml(entry?.phone || '')}" placeholder="+7 700 000 00 00"></div>
        <div class="form-group"><label>Желаемая дата</label><input class="form-control" id="wl-date" type="date" value="${entry?.desired_date || ''}"><small>Оставьте пустым для ближайшего свободного времени.</small></div>
        <div class="form-row" style="display:grid;grid-template-columns:1fr 1fr;gap:12px"><div class="form-group"><label>Время от</label><input class="form-control" id="wl-time-start" type="time" value="${entry?.desired_time_start || ''}"></div><div class="form-group"><label>Время до</label><input class="form-control" id="wl-time-end" type="time" value="${entry?.desired_time_end || ''}"></div></div>
        <div class="form-row" style="display:grid;grid-template-columns:1fr 1fr;gap:12px"><div class="form-group"><label>КПП</label><select class="form-control" id="wl-transmission"><option value="">Любая</option><option value="automatic" ${entry?.transmission === 'automatic' ? 'selected' : ''}>АКПП</option><option value="manual" ${entry?.transmission === 'manual' ? 'selected' : ''}>МКПП</option></select></div><div class="form-group"><label>Пол инструктора</label><select class="form-control" id="wl-gender"><option value="">Не важно</option><option value="male" ${entry?.instructor_gender === 'male' ? 'selected' : ''}>Мужчина</option><option value="female" ${entry?.instructor_gender === 'female' ? 'selected' : ''}>Женщина</option></select></div></div>
        <div class="form-group"><label>Инструктор</label><select class="form-control" id="wl-instructor"><option value="">Любой инструктор</option>${instructors.filter(i => i.is_active !== false).map(i => `<option value="${i.id}" ${String(i.id) === String(selectedInstructor) ? 'selected' : ''}>${escapeHtml(i.name)}</option>`).join('')}</select></div>
        <div class="form-group"><label>Заметки</label><textarea class="form-control" id="wl-notes" rows="3" placeholder="Например: удобнее написать в WhatsApp">${escapeHtml(entry?.notes || '')}</textarea></div>
      </form>`;
    save.textContent = entry ? 'Сохранить изменения' : 'Добавить клиента';
    save.style.display = 'block';
    save.onclick = async () => {
        const payload = {
            name: document.getElementById('wl-name').value.trim(), phone: document.getElementById('wl-phone').value.trim() || null,
            desired_date: document.getElementById('wl-date').value || null, desired_time_start: document.getElementById('wl-time-start').value || null,
            desired_time_end: document.getElementById('wl-time-end').value || null, transmission: document.getElementById('wl-transmission').value || null,
            instructor_gender: document.getElementById('wl-gender').value || null, instructor_id: Number(document.getElementById('wl-instructor').value) || null,
            notes: document.getElementById('wl-notes').value.trim() || null,
        };
        if (!payload.name) { showToast('Укажите имя клиента', 'error'); return; }
        if (payload.desired_time_start && payload.desired_time_end && payload.desired_time_end <= payload.desired_time_start) { showToast('Время «до» должно быть позже времени «от»', 'error'); return; }
        try {
            if (entry) await apiPut(`/waiting-list/${entry.id}`, payload); else await apiPost('/waiting-list', payload);
            closeModal(); showToast(entry ? 'Запись обновлена' : 'Клиент добавлен в лист ожидания'); loadWaitingList();
        } catch (e) { showToast(e.message, 'error'); }
    };
    modal.classList.remove('hidden');
}

// ─── FAQ по страницам сайта ────────────────────────────────────────────────
function escapeAttr(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function loadPageFaq() {
    const box = document.getElementById('page-faq-list');
    if (!box) return;
    const data = await apiGet('/page-faq');
    if (!data) return;
    if (!data.length) {
        box.innerHTML = '<p style="color:var(--text-secondary);padding:16px;">Нет данных</p>';
        return;
    }
    const langName = { ru: 'RU', kk: 'KK', en: 'EN' };
    box.innerHTML = data.map(page => `
        <div class="card" style="margin-bottom:18px;">
            <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
                <div style="min-width:0;">
                    <strong style="font-size:15px;">${escapeHtml(page.page_title)}</strong>
                    <div style="color:var(--text-muted);font-size:13px;">${escapeHtml(page.page_url)} · ${langName[page.lang] || page.lang}</div>
                </div>
                <span style="color:var(--text-muted);font-size:13px;">${page.items.length} вопр.</span>
            </div>
            ${page.items.map(it => `
                <div class="faq-admin-item" style="flex-direction:column;align-items:stretch;gap:8px;">
                    <input class="form-control" id="pfq-${it.id}" value="${escapeAttr(it.question)}" placeholder="Вопрос">
                    <textarea class="form-control" id="pfa-${it.id}" rows="3" placeholder="Ответ">${escapeHtml(it.answer)}</textarea>
                    <div style="display:flex;gap:8px;justify-content:flex-end;">
                        <button class="btn btn-outline btn-sm" onclick="savePageFaqItem(${it.id})">💾 Сохранить</button>
                        <button class="btn btn-danger btn-sm" onclick="deletePageFaqItem(${it.id})">🗑️ Удалить</button>
                    </div>
                </div>
            `).join('')}
            <button class="btn btn-primary btn-sm" style="margin-top:10px;"
                onclick="createPageFaqItem('${escapeAttr(page.page_url)}','${escapeAttr(page.page_title)}','${escapeAttr(page.lang)}')">+ Добавить вопрос на эту страницу</button>
        </div>
    `).join('');
}

async function savePageFaqItem(id) {
    const q = document.getElementById('pfq-' + id).value.trim();
    const a = document.getElementById('pfa-' + id).value.trim();
    if (!q || !a) { showToast('Заполните вопрос и ответ', 'error'); return; }
    await apiPut('/page-faq/' + id, { question: q, answer: a });
    showToast('Сохранено');
    loadPageFaq();
}

async function deletePageFaqItem(id) {
    if (!confirm('Удалить этот вопрос?')) return;
    await apiDelete('/page-faq/' + id);
    showToast('Удалено');
    loadPageFaq();
}

async function createPageFaqItem(pageUrl, pageTitle, lang) {
    const q = prompt('Новый вопрос:');
    if (!q) return;
    const a = prompt('Ответ:');
    if (!a) return;
    await apiPost('/page-faq', { page_url: pageUrl, page_title: pageTitle, lang: lang, question: q, answer: a });
    showToast('Вопрос добавлен');
    loadPageFaq();
}
